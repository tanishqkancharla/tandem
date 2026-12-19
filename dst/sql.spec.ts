import { PGlite } from "@electric-sql/pglite"
import type {
	TandemStorageApi,
	TandemStorageTuple,
} from "@tanishqkancharla/tandem-server"
import {
	tandemMigrations,
	TandemSqlStorage,
	type TandemSqlStorageArgs,
	type TandemSqlRow,
} from "@tanishqkancharla/tandem-server/sql"
import { expect, test } from "vitest"
import {
	formatArtifact,
	memorySink,
	parseArtifact,
	replay,
} from "./DstReplay.js"
import { DstSimulation } from "./DstSimulation.js"
import { dstSchemaDefinition, type DstSchema } from "./DstWorld.js"

const tables = {
	tasks: {
		table: "tasks",
		idColumns: ["id"],
		encode: ({ projectId, text, note, done, priority }) => ({
			projectId,
			text,
			note: note ?? null,
			done,
			priority,
		}),
		decode: (row) => {
			const { note, ...rest } = row
			return {
				...rest,
				...(note === null ? {} : { note }),
			} as DstSchema["tasks"]
		},
	},
	memberships: {
		table: "memberships",
		idColumns: ["project_id", "member_id"],
		encode: ({ role }) => ({ role }),
		decode: (row) => ({
			id: [row.project_id as string, row.member_id as string],
			role: row.role as string,
		}),
	},
} satisfies NonNullable<TandemSqlStorageArgs<DstSchema>["tables"]>

/**
 * Opens fresh SQL storage over the same database after every few commits, as
 * a server restart would. Commit counts keep the restarts in the same places
 * when a trace replays.
 */
class RestartingSqlStorage implements TandemStorageApi<
	TandemStorageTuple<DstSchema>
> {
	restarts = 0
	private commits = 0
	private current: TandemSqlStorage<DstSchema>
	private readonly open: () => TandemSqlStorage<DstSchema>

	constructor(open: () => TandemSqlStorage<DstSchema>) {
		this.open = open
		this.current = open()
	}

	scan(
		...args: Parameters<TandemStorageApi<TandemStorageTuple<DstSchema>>["scan"]>
	) {
		return this.current.scan(...args)
	}

	async commit(
		...args: Parameters<
			TandemStorageApi<TandemStorageTuple<DstSchema>>["commit"]
		>
	) {
		await this.current.commit(...args)
		if (++this.commits % 5 !== 0) return
		this.current = this.open()
		this.restarts++
	}

	close() {
		return this.current.close()
	}
}

test.each([3, 7, 19, 42, 81])(
	"SQL storage survives network faults, client crashes, and server restarts, seed %i",
	async (seed) => {
		const db = new PGlite()
		await db.exec(`
		create table projects (id text primary key, name text);
		create table tasks (id text primary key, "projectId" text, text text, note text, done boolean, priority integer);
		create table comments (id text primary key, "taskId" text, body text);
		create table memberships (project_id text, member_id text, role text, primary key (project_id, member_id));
	`)
		for (const { statements } of tandemMigrations("postgres"))
			for (const { sql, parameters } of statements)
				await db.query(sql, [...parameters])
		const storage = () =>
			new RestartingSqlStorage(
				() =>
					new TandemSqlStorage<DstSchema>({
						dialect: "postgres",
						schema: dstSchemaDefinition,
						tables,
						query: async ({ sql, parameters }) =>
							(await db.query<TandemSqlRow>(sql, [...parameters])).rows,
						commit: async (statements) => {
							await db.transaction(async (tx) => {
								for (const { sql, parameters } of statements)
									await tx.query(sql, [...parameters])
							})
						},
					}),
			)
		const sink = memorySink()
		const restarting = storage()

		const result = await new DstSimulation({
			seed,
			steps: 1000,
			faultRate: 0.15,
			crashRate: 0.02,
			namedAppendRate: 0.15,
		}).execute(sink, restarting)

		expect(result.violation).toBeUndefined()
		expect(restarting.restarts).toBeGreaterThan(0)
		for (const [name, state] of Object.entries(result.states))
			if (name !== "server") expect(state).toEqual(result.states.server)
		expect(result.trace.some((event) => event.type === "crash")).toBe(true)
		expect(result.trace.some((event) => event.type === "drop")).toBe(true)
		expect(result.trace.some((event) => event.type === "mutate")).toBe(true)

		// Replaying the trace over a fresh database reaches the same result.
		await db.exec(
			"truncate projects, tasks, comments, memberships, tandem_clients",
		)
		const replayed = await replay(
			parseArtifact(formatArtifact(sink.lines)),
			storage(),
		)

		expect(replayed.divergence).toBeUndefined()
		expect(replayed.violation).toBeUndefined()
		await db.close()
	},
	30_000,
)
