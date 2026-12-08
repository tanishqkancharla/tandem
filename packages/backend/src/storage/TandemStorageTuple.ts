import type {
	AnySchema,
	ClientId,
	MutationId,
	SchemaToTupleSchema,
} from "@tanishqkancharla/tandem-core"

/** The last mutation the backend applied for a client. */
export type TandemClientAckTuple = {
	key: ["client", ClientId]
	value: { lastMutationId: MutationId }
}

/** What the backend keeps in storage: app records and acknowledgements. */
export type TandemStorageTuple<Schema extends AnySchema> =
	| SchemaToTupleSchema<Schema>
	| TandemClientAckTuple
