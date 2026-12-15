import { eq } from "drizzle-orm";
import { z } from "zod";
import { requireUser } from "@/lib/auth/guards";
import { mockChangePassword, mockSignIn, mockSignOut } from "@/lib/auth/mock";
import { localMock } from "@/lib/config/env";
import { db } from "@/lib/db";
import { profiles } from "@/lib/db/schema";
import {
  BUCKETS,
  putObject,
  readObject,
  verifyStorageURL,
  type Bucket,
} from "@/lib/supabase/storage";
import { body, fail, ok, route } from "@/lib/utils/http";

const passwordSchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^(?=.*[a-z])(?=.*\d)/i, "Use at least one letter and one number.");

const mockAuthSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("login"),
    email: z.email(),
    password: z.string().min(1).max(128),
  }),
  z.object({
    action: z.literal("signup"),
    email: z.email(),
    password: passwordSchema,
    fullName: z.string().trim().min(1).max(120),
  }),
  z.object({ action: z.literal("signout") }),
  z.object({ action: z.literal("password"), password: passwordSchema }),
  z.object({
    action: z.literal("profile"),
    fullName: z.string().trim().min(1).max(120),
  }),
]);

export const mockAuth = route(async (request) => {
  if (!localMock) fail("NOT_FOUND", "Not found.");
  const input = await body(request, mockAuthSchema);
  if (input.action === "signup") {
    await mockSignIn(input.email, input.password, input.fullName);
  }
  if (input.action === "login") {
    await mockSignIn(input.email, input.password);
  }
  if (input.action === "signout") {
    await mockSignOut();
  }
  if (input.action === "password") {
    await mockChangePassword((await requireUser()).id, input.password);
  }
  if (input.action === "profile") {
    await (await db())
      .update(profiles)
      .set({ fullName: input.fullName })
      .where(eq(profiles.id, (await requireUser()).id));
  }
  return ok();
});

export type MockStorageContext = {
  params: Promise<{ bucket: string; parts: string[] }>;
};

async function resolveStorageObject(
  request: Request,
  context: MockStorageContext,
  method: "GET" | "PUT",
) {
  const { bucket: name, parts } = await context.params;
  const bucket = name as Bucket;
  if (
    !localMock ||
    !BUCKETS.includes(bucket) ||
    parts.some(
      (part) => !/^[\w.-]+$/.test(part) || part === "." || part === "..",
    )
  ) {
    fail("NOT_FOUND", "Object not found.");
  }
  const path = parts.join("/");
  const query = new URL(request.url).searchParams;
  if (
    !(method === "GET" && bucket === "org-assets") &&
    !verifyStorageURL(bucket, path, method, query)
  ) {
    fail("FORBIDDEN", "This storage URL is invalid or expired.");
  }
  return { path, bucket, query };
}

export const mockStoragePut = route(
  async (request, context: MockStorageContext) => {
    const { path, bucket, query } = await resolveStorageObject(
      request,
      context,
      "PUT",
    );
    const limit = bucket === "org-assets" ? 1048576 : 52428800;
    if (Number(request.headers.get("content-length")) > limit) {
      fail("BAD_REQUEST", "This file is too large.");
    }
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength > limit) {
      fail("BAD_REQUEST", "This file is too large.");
    }
    await putObject(
      bucket,
      path,
      bytes,
      request.headers.get("content-type") || "application/octet-stream",
      query.get("upsert") === "1",
    );
    return ok();
  },
);

const MIME_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  webm: "video/webm",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  gz: "application/gzip",
  json: "application/json",
};

export const mockStorageGet = route(
  async (request, context: MockStorageContext) => {
    const { path, bucket } = await resolveStorageObject(request, context, "GET");
    const data = await readObject(bucket, path);
    if (!data) fail("NOT_FOUND", "Object not found.");
    const type =
      MIME_TYPES[path.split(".").at(-1) ?? ""] ?? "application/octet-stream";
    const headers = new Headers({
      "Content-Type": type,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
      "Accept-Ranges": "bytes",
    });
    const range = request.headers.get("range")?.match(/^bytes=(\d+)-(\d*)$/);
    if (range) {
      const start = Number(range[1]);
      const end = Math.min(
        range[2] ? Number(range[2]) : data.length - 1,
        data.length - 1,
      );
      if (start > end) {
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": "bytes */" + data.length },
        });
      }
      headers.set(
        "Content-Range",
        "bytes " + start + "-" + end + "/" + data.length,
      );
      headers.set("Content-Length", String(end - start + 1));
      return new Response(new Uint8Array(data.subarray(start, end + 1)), {
        status: 206,
        headers,
      });
    }
    headers.set("Content-Length", String(data.length));
    return new Response(new Uint8Array(data), { headers });
  },
);
