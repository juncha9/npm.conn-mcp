import { adoptCatalog, type TakeoverInput } from "@/modules/live/serve";
import { s3ServeOptions } from "./server";

/** Entry a running older s3 server imports to switch to this version; see `@/modules/live/serve`. */
export async function takeover(input: TakeoverInput): Promise<void> {
    await adoptCatalog(input, s3ServeOptions());
}
