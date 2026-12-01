import { collection, defineSchema, t } from "@tanishqkancharla/tandem-core"

export type Task = { id: string; text: string; done: boolean }
export type AppSchema = { tasks: Task }

export const schema = defineSchema({
	tasks: collection({ id: t.id(), text: t.string(), done: t.boolean() }),
})
