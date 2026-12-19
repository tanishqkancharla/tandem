import {
	collection,
	defineMutators,
	defineSchema,
	t,
	tag,
	TandemClient,
	type ClientId,
	type MutationId,
	type SchemaFromCollections,
} from "@tanishqkancharla/tandem-core"
import * as errore from "errore"
import { Miniflare } from "miniflare"
import mysql from "mysql2"
import pg from "pg"
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest"
import { TandemBackend, TandemServer } from "../src/index.js"
import {
	TandemD1Storage,
	TandemMysqlStorage,
	TandemPostgresStorage,
	TandemSqlStorage,
	type TandemSqlRow,
} from "../src/sql.js"

const schema = defineSchema({
	tasks: collection({
		id: t.id(),
		text: t.string(),
		done: t.boolean(),
		score: t.number(),
	}),
})
type Schema = SchemaFromCollections<typeof schema.collections>

/** Reads the shared task before writing it, so a stale read loses text. */
const mutators = defineMutators(schema, {
	append: {
		args: (input: unknown) => input as { text: string },
		run: async (tx, { text }) => {
			const task = await tx.get("tasks", "shared")
			tx.set("tasks", {
				id: "shared",
				text: (task?.text ?? "") + text,
				done: false,
				score: 0,
			})
		},
	},
})

const appendMutation = (text: string) => ({
	id: tag<MutationId>(1),
	ops: [],
	mutator: { name: "append", args: { text } },
})
type Database = {
	storage: () => TandemSqlStorage<Schema>
	/** Storage over its own one-connection pool, as in a separate process. */
	pooledStorage: () => {
		storage: TandemSqlStorage<Schema>
		close: () => Promise<void>
	}
	query: (sql: string) => Promise<TandemSqlRow[]>
	close: () => Promise<void>
}

async function database(
	dialect: "d1" | "postgres" | "mysql",
): Promise<Database> {
	if (dialect === "d1") {
		const runtime = new Miniflare({
			modules: true,
			script: "export default {fetch() {return new Response('ok')}}",
			compatibilityDate: "2026-07-01",
			d1Databases: { DB: "schema-storage-test" },
		})
		const db = await runtime.getD1Database("DB")
		return {
			storage: () => new TandemD1Storage({ schema, database: db }),
			pooledStorage: () => ({
				storage: new TandemD1Storage({ schema, database: db }),
				close: () => Promise.resolve(),
			}),
			query: async (sql) => (await db.prepare(sql).all()).results,
			close: () => runtime.dispose(),
		}
	}
	if (dialect === "postgres") {
		const db = new pg.Pool({
			connectionString: process.env.TANDEM_POSTGRES_URL,
		})
		return {
			storage: () => new TandemPostgresStorage({ schema, database: db }),
			pooledStorage: () => {
				const pool = new pg.Pool({
					connectionString: process.env.TANDEM_POSTGRES_URL,
					max: 1,
				})
				return {
					storage: new TandemPostgresStorage({ schema, database: pool }),
					close: () => pool.end(),
				}
			},
			query: async (sql) => (await db.query(sql)).rows,
			close: () => db.end(),
		}
	}
	const db = mysql.createPool(process.env.TANDEM_MYSQL_URL!)
	return {
		storage: () => new TandemMysqlStorage({ schema, database: db }),
		pooledStorage: () => {
			const pool = mysql.createPool({
				uri: process.env.TANDEM_MYSQL_URL!,
				connectionLimit: 1,
			})
			return {
				storage: new TandemMysqlStorage({ schema, database: pool }),
				close: () => pool.promise().end(),
			}
		},
		query: async (sql) => (await db.promise().query(sql))[0] as TandemSqlRow[],
		close: () => db.promise().end(),
	}
}

for (const dialect of ["d1", "postgres", "mysql"] as const) {
	describe.skipIf(
		(dialect === "postgres" && !process.env.TANDEM_POSTGRES_URL) ||
			(dialect === "mysql" && !process.env.TANDEM_MYSQL_URL),
	)(`${dialect} schema and database handle`, () => {
		let db: Database
		let server: TandemServer<Schema, {}>
		beforeAll(async () => {
			db = await database(dialect)
		}, 30_000)
		afterAll(async () => {
			await db?.close()
		})
		beforeEach(async () => {
			await db.query("drop table if exists tasks")
			await db.query("drop table if exists tandem_clients")
			await db.query("drop table if exists tandem_migrations")
			await db.query(
				`create table tasks (id varchar(255) primary key, text varchar(255) not null, done ${dialect === "postgres" ? "boolean" : "integer"} not null, score double precision not null, audit_note varchar(255) default 'App owned', check (text <> 'forbidden'))`,
			)
			const storage = db.storage()
			await storage.migrate()
			server = new TandemServer({ schema, relations: {}, storage })
		})

		test("syncs existing rows with inferred names and types, preserving app columns", async () => {
			await using cleanup = new errore.AsyncDisposableStack()
			cleanup.defer(() => server.close())
			await db.query(
				"alter table tasks add column owner_id varchar(255) not null",
			)
			await db.query(
				`insert into tasks (id, text, done, score, owner_id) values ('existing', 'From SQL', ${dialect === "postgres" ? "false" : "0"}, 1.5, 'owner-1')`,
			)
			const alice = new TandemClient({ schema, remote: server })
			const bob = new TandemClient({ schema, remote: server })
			cleanup.defer(() => alice.close())
			cleanup.defer(() => bob.close())
			const subscription = bob.subscribe({ collection: "tasks" }, () => {})
			cleanup.defer(() => subscription.destroy())
			await bob.pullFromRemote()
			expect(bob.query({ collection: "tasks" })).toEqual([
				{ id: "existing", text: "From SQL", done: false, score: 1.5 },
			])
			const text = "Robert'); DROP TABLE tasks;--"
			const tx = alice.transact()
			tx.set("tasks", { id: "existing", text, done: true, score: 2.25 })
			await alice.commit(tx)
			await bob.pullFromRemote()
			expect(bob.query({ collection: "tasks" })).toEqual([
				{ id: "existing", text, done: true, score: 2.25 },
			])
			expect(await db.query("select * from tasks")).toEqual([
				{
					id: "existing",
					text,
					done: dialect === "postgres" ? true : 1,
					score: 2.25,
					audit_note: "App owned",
					owner_id: "owner-1",
				},
			])
			await alice.close()
			await bob.close()
			await server.close()
			const reopened = new TandemServer({
				schema,
				relations: {},
				storage: db.storage(),
			})
			cleanup.defer(() => reopened.close())
			expect(await reopened.query({ collection: "tasks" })).toEqual([
				{ id: "existing", text, done: true, score: 2.25 },
			])
			await reopened.transaction((remove) => {
				remove.remove("tasks", "existing")
			})
			expect(await db.query("select * from tasks")).toEqual([])
		})

		// D1 has no interactive transactions, so its writers share one backend.
		describe.skipIf(dialect === "d1")("backends sharing the database", () => {
			const backend = () =>
				new TandemBackend({
					schema,
					relations: {},
					storage: db.storage(),
					mutators,
				})
			const pooledBackend = (cleanup: errore.AsyncDisposableStack) => {
				const { storage, close } = db.pooledStorage()
				const each = new TandemBackend({
					schema,
					relations: {},
					storage,
					mutators,
				})
				cleanup.defer(close)
				cleanup.defer(() => each.close())
				return each
			}

			test("apply concurrent appends to one row without losing any", async () => {
				await using cleanup = new errore.AsyncDisposableStack()
				cleanup.defer(() => server.close())
				// One connection each: a transaction that needed a second
				// connection to report its failure would wait forever.
				const backends = [1, 2, 3].map(() => pooledBackend(cleanup))
				const letters = [..."abcdefghijklmnopqrstuvwxyz0123"]

				const results = await Promise.all(
					letters.map((letter, index) =>
						backends[index % backends.length].push({
							clientId: tag<ClientId>(`client-${letter}`),
							mutations: [appendMutation(letter)],
						}),
					),
				)

				expect(results).toEqual(letters.map(() => ({ ok: true })))
				const [row] = await db.query("select text from tasks")
				expect([...(row.text as string)].sort()).toEqual(letters.sort())
			})

			test("apply a mutation retried on two backends once", async () => {
				await using cleanup = new errore.AsyncDisposableStack()
				cleanup.defer(() => server.close())
				const backends = [backend(), backend()]
				for (const each of backends) cleanup.defer(() => each.close())
				const request = {
					clientId: tag<ClientId>("retrying"),
					mutations: [appendMutation("x")],
				}

				const results = await Promise.all(
					backends.map((each) => each.push(request)),
				)

				expect(results).toEqual([{ ok: true }, { ok: true }])
				expect(await db.query("select text from tasks")).toEqual([
					{ text: "x" },
				])
			})

			test("give a fresh backend per request the same state as one backend", async () => {
				await using cleanup = new errore.AsyncDisposableStack()
				cleanup.defer(() => server.close())
				const clientId = tag<ClientId>("stateless")
				const request = async <T>(
					run: (each: TandemBackend<Schema, {}, typeof mutators>) => Promise<T>,
				) => {
					const each = backend()
					const result = await run(each)
					await each.close()
					return result
				}

				for (const [index, text] of ["a", "b", "c"].entries())
					await request((each) =>
						each.push({
							clientId,
							mutations: [
								{ ...appendMutation(text), id: tag<MutationId>(index + 1) },
							],
						}),
					)
				const retried = await request((each) =>
					each.push({ clientId, mutations: [appendMutation("a")] }),
				)
				const pulled = await request((each) =>
					each.pull({ clientId, scanWindow: [{ collection: "tasks" }] }),
				)

				expect(retried).toEqual({ ok: true })
				expect(pulled).toMatchObject({
					lastMutationId: 3,
					patch: {
						reset: true,
						set: [
							{ collection: "tasks", value: { id: "shared", text: "abc" } },
						],
					},
				})
			})

			test("return a failed write inside a transaction as unavailable on a one-connection pool", async () => {
				await using cleanup = new errore.AsyncDisposableStack()
				cleanup.defer(() => server.close())
				const each = pooledBackend(cleanup)

				const result = await each.push(
					{
						clientId: tag<ClientId>("forbidden"),
						mutations: [
							{
								id: tag<MutationId>(1),
								ops: [
									{
										type: "set",
										collection: "tasks",
										value: {
											id: "t",
											text: "forbidden",
											done: false,
											score: 0,
										},
									},
								],
							},
						],
					},
					{ allowOps: true },
				)

				expect(result).toMatchObject({ error: "unavailable" })
				expect(await db.query("select * from tasks")).toEqual([])
			})

			test("retry a server transaction when a concurrent push updates the same row", async () => {
				await using cleanup = new errore.AsyncDisposableStack()
				cleanup.defer(() => server.close())
				const [serverA, serverB] = [backend(), backend()]
				cleanup.defer(() => serverA.close())
				cleanup.defer(() => serverB.close())
				await serverA.push({
					clientId: tag<ClientId>("seed"),
					mutations: [appendMutation("s")],
				})

				let attempts = 0
				const readFirst = Promise.withResolvers<void>()
				const pushDone = Promise.withResolvers<void>()
				const serverTx = serverA.transaction(async (tx) => {
					attempts += 1
					const task = await tx.get("tasks", "shared")
					if (attempts === 1) {
						readFirst.resolve()
						// On MySQL SERIALIZABLE, a read holds a shared lock until the
						// push starts waiting and triggers a deadlock; do not deadlock
						// the test harness by waiting for pushDone before writing on MySQL.
						if (dialect === "postgres") await pushDone.promise
					}
					tx.set("tasks", { ...task!, text: `${task!.text}R` })
					return task!.text
				})
				await readFirst.promise
				const pushed = await serverB.push({
					clientId: tag<ClientId>("pusher"),
					mutations: [appendMutation("P")],
				})
				pushDone.resolve()
				await serverTx

				expect(pushed).toEqual({ ok: true })
				expect(await db.query("select text from tasks")).toEqual([
					{ text: expect.stringMatching(/^s(PR|RP)$/) },
				])
				if (dialect === "postgres") expect(attempts).toBeGreaterThanOrEqual(2)
			})

			test("pull an acknowledgement and its writes from one snapshot", async () => {
				await using cleanup = new errore.AsyncDisposableStack()
				cleanup.defer(() => server.close())
				const [writer, reader] = [backend(), backend()]
				cleanup.defer(() => writer.close())
				cleanup.defer(() => reader.close())
				const clientId = tag<ClientId>("writer")
				const count = 40
				let writing = true
				const pushed: unknown[] = []
				const pushes = (async () => {
					for (let id = 1; id <= count; id++)
						pushed.push(
							await writer.push(
								{
									clientId,
									mutations: [
										{
											id: tag<MutationId>(id),
											ops: [
												{
													type: "set",
													collection: "tasks",
													value: {
														id: `t${id}`,
														text: "x",
														done: false,
														score: id,
													},
												},
											],
										},
									],
								},
								{ allowOps: true },
							),
						)
					writing = false
				})()

				const torn: string[] = []
				let pulls = 0
				while (writing) {
					const pulled = await reader.pull({
						clientId,
						scanWindow: [{ collection: "tasks" }],
					})
					if ("error" in pulled) throw new Error(pulled.message)
					pulls += 1
					// Only this client writes, so the records are exactly its
					// acknowledged mutations.
					const ids = (pulled.patch.set ?? [])
						.map(({ value }) => value.score)
						.sort((a, b) => a - b)
					const expected = Array.from(
						{ length: pulled.lastMutationId },
						(_, i) => i + 1,
					)
					if (JSON.stringify(ids) !== JSON.stringify(expected))
						torn.push(`ack ${pulled.lastMutationId}, records ${ids.join(",")}`)
				}
				await pushes

				expect(pushed).toEqual(Array(count).fill({ ok: true }))
				expect(pulls).toBeGreaterThan(5)
				expect(torn).toEqual([])
			})

			test("does not retry an application error that carries a SQL conflict code", async () => {
				await using cleanup = new errore.AsyncDisposableStack()
				cleanup.defer(() => server.close())
				const each = backend()
				cleanup.defer(() => each.close())
				const appError = Object.assign(new Error("Application refused"), {
					code: dialect === "postgres" ? "23505" : "ER_DUP_ENTRY",
				})
				let attempts = 0

				const thrown = await each
					.transaction(() => {
						attempts += 1
						throw appError
					})
					.catch((error: unknown) => error)

				expect(attempts).toBe(1)
				expect(thrown).toBe(appError)
			})
		})

		test("rolls back failed writes and retries the same mutation atomically", async () => {
			await using cleanup = new errore.AsyncDisposableStack()
			cleanup.defer(() => server.close())
			const request = {
				clientId: tag<ClientId>("retry"),
				mutations: [
					{
						id: tag<MutationId>(1),
						ops: ["Valid", "forbidden"].map((text, index) => ({
							type: "set" as const,
							collection: "tasks" as const,
							value: { id: `task-${index}`, text, done: false, score: index },
						})),
					},
				],
			}
			expect(await server.push(request)).toMatchObject({ error: "unavailable" })
			expect(await db.query("select * from tasks")).toEqual([])
			request.mutations[0].ops[1].value.text = "Allowed"
			expect(await server.push(request)).toEqual({ ok: true })
			expect(await server.query({ collection: "tasks" })).toEqual([
				{ id: "task-0", text: "Valid", done: false, score: 0 },
				{ id: "task-1", text: "Allowed", done: false, score: 1 },
			])
		})
	})
}

test("rejects schemas without runtime field types before accessing the database", () => {
	const schema = defineSchema({
		tasks: collection<{ id: string; text: string }>({ fields: ["id", "text"] }),
	})
	// Invalid schema fails before any D1 binding can be used.
	expect(() => new TandemD1Storage({ schema, database: undefined! })).toThrow(
		"use collection({ id: t.id(), ... })",
	)
})
