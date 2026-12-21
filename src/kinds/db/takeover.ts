import { adoptCatalog, type TakeoverInput } from "@/modules/live/serve";
import { dbServeOptions } from "./server";

/** Entry a running older db server imports to switch to this version; see `@/modules/live/serve`. */
export async function takeover(input: TakeoverInput): Promise<void> {
    await adoptCatalog(input, dbServeOptions());
}
