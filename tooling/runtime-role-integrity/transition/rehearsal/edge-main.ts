import { handleStaffHold } from "./hold.ts";

declare const EdgeRuntime: {
  userWorkers: {
    create(options: {
      servicePath: string;
      memoryLimitMb: number;
      workerTimeoutMs: number;
      noModuleCache: boolean;
      envVars: [string, string][];
    }): Promise<{ fetch(request: Request): Promise<Response> }>;
  };
};

const root = "/lab/edge";
const workers = EdgeRuntime.userWorkers;

Deno.serve(async (request) => {
  const match = /^\/(restore|candidate|hold)\/([a-z][a-z0-9-]*)$/
    .exec(new URL(request.url).pathname);
  if (!match) return new Response(null, { status: 404 });
  const [, variant, slug] = match;
  if (variant === "hold" && slug !== "set-password") {
    return handleStaffHold(request);
  }
  try {
    const worker = await workers.create({
      servicePath: `${root}/${variant}/${slug}`,
      memoryLimitMb: 150,
      workerTimeoutMs: 30_000,
      noModuleCache: false,
      envVars: Object.entries(Deno.env.toObject()),
    });
    return await worker.fetch(request);
  } catch (error) {
    console.error(
      "lab_worker_failed",
      variant,
      slug,
      error instanceof Error ? error.name : "other",
    );
    return Response.json({ code: "lab_worker_failed" }, { status: 502 });
  }
});
