import { getDb, type DbExecutor } from "./index";

/** Recheck ownership under the same SQLite write lock as the change it authorizes. */
export type WriteGuard = (tx: DbExecutor) => void;

export async function guardedWrite<T>(assertCurrent: WriteGuard | undefined, write: (tx: DbExecutor) => T): Promise<T> {
	const db = await getDb();
	if (!assertCurrent) return write(db);
	return db.transaction((tx) => {
		assertCurrent(tx);
		return write(tx);
	}, { behavior: "immediate" });
}
