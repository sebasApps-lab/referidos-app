import { createPilotHandler } from "./handler.ts";

Deno.serve(createPilotHandler("v1"));
