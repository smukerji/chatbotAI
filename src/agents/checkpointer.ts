import { MongoDBSaver } from "@langchain/langgraph-checkpoint-mongodb";
import clientPromise from "../db";

let saverPromise: Promise<MongoDBSaver> | undefined;

/** Lazily built, cached for the life of the process — same client Torri already uses. */
export function getCheckpointer(): Promise<MongoDBSaver> {
  if (!saverPromise) {
    saverPromise = (async () => {
      const client = await clientPromise;
      const saver = new MongoDBSaver({
        client,
        checkpointCollectionName: "agent_checkpoints",
        checkpointWritesCollectionName: "agent_checkpoint_writes",
      });
      const errors = await saver.setup();
      if (errors.length > 0) {
        const fatal = errors.filter((e) => !/already exists/i.test(e.message));
        if (fatal.length > 0) throw fatal[0];
      }
      return saver;
    })();
  }
  return saverPromise;
}
