import * as errore from "errore"

export type TandemBackendOperation =
	| "after"
	| "cancel"
	| "close"
	| "commit"
	| "connect"
	| "disconnect"
	| "poke"
	| "pull"
	| "push"
	| "get"
	| "list"
	| "query"
	| "remove"
	| "scan"
	| "set"
	| "update"

export class TandemBackendError extends errore.createTaggedError({
	name: "TandemBackendError",
	message: "Tandem server $operation failed",
}) {}
