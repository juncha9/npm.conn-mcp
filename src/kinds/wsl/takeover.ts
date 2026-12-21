import { adoptCatalog, type TakeoverInput } from "@/modules/live/serve";
import { wslServeOptions } from "./server";

/** Entry a running older wsl server imports to switch to this version; see `@/modules/live/serve`. */
export async function takeover(input: TakeoverInput): Promise<void> {
    await adoptCatalog(input, wslServeOptions());
}
