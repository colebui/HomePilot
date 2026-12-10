"use server";

import { refresh } from "next/cache";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { HomePilotError } from "@/lib/homepilot/source";
import { env } from "@/lib/server/env";
import { getHomePilot } from "@/lib/server/homepilot";
import { SESSION_COOKIE, SESSION_TTL_MS, safeEqual, sessionSecret, signSession } from "@/lib/server/session";

/**
 * Server Actions. Each one checks the session itself (getHomePilot redirects to /login without
 * one), because actions can be called by a direct POST, not just from this UI.
 */

export interface CommandState {
  reply: string | null;
  error: string | null;
  understoodBy?: string;
  model?: string;
}

const failure = (err: unknown): string =>
  err instanceof HomePilotError ? err.message : "Something went wrong. Nothing was changed.";

export async function sendCommand(_prev: CommandState, form: FormData): Promise<CommandState> {
  const text = z.string().trim().min(1).max(1000).safeParse(form.get("text"));
  if (!text.success) return { reply: null, error: "Type something for HomePilot first." };
  try {
    const hp = await getHomePilot();
    const out = await hp.say(text.data);
    refresh();
    return { reply: out.reply, error: null, understoodBy: out.understoodBy, model: out.model };
  } catch (err) {
    return { reply: null, error: failure(err) };
  }
}

const Id = z.string().min(1).max(64).regex(/^[A-Za-z0-9_]+$/);

export async function completeTask(id: string): Promise<{ ok: boolean; error?: string }> {
  const parsed = Id.safeParse(id);
  if (!parsed.success) return { ok: false, error: "Unknown task." };
  try {
    await (await getHomePilot()).completeTask(parsed.data);
    refresh();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: failure(err) };
  }
}

export async function deleteExpense(id: string): Promise<{ ok: boolean; error?: string }> {
  const parsed = Id.safeParse(id);
  if (!parsed.success) return { ok: false, error: "Unknown expense." };
  try {
    await (await getHomePilot()).deleteExpense(parsed.data);
    refresh();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: failure(err) };
  }
}

/** Approve or deny goes through the same path as a text, so the service's own rules apply. */
export async function decideApproval(code: string, decision: "approve" | "deny"): Promise<CommandState> {
  const parsed = z.string().regex(/^[A-Z0-9]{4,8}$/).safeParse(code);
  if (!parsed.success) return { reply: null, error: "Unknown approval." };
  try {
    const out = await (await getHomePilot()).say(`${decision} ${parsed.data}`);
    refresh();
    return { reply: out.reply, error: null };
  } catch (err) {
    return { reply: null, error: failure(err) };
  }
}

export async function login(_prev: { error: string | null }, form: FormData): Promise<{ error: string | null }> {
  const e = env();
  if (e.HOMEPILOT_MODE === "demo") redirect("/");
  const given = String(form.get("token") ?? "");
  if (!given || !(await safeEqual(given, e.HOMEPILOT_API_TOKEN!))) {
    // Same message for every failure, and a short pause to slow down guessing.
    await new Promise((r) => setTimeout(r, 600));
    return { error: "That token didn't match." };
  }
  const secret = await sessionSecret({ explicit: e.DASHBOARD_SESSION_SECRET, apiToken: e.HOMEPILOT_API_TOKEN });
  const expires = Date.now() + SESSION_TTL_MS;
  (await cookies()).set(SESSION_COOKIE, await signSession(secret, expires), {
    httpOnly: true,
    sameSite: "strict",
    // Secure whenever the dashboard is reached over HTTPS (for example through Tailscale Serve).
    secure: ((await headers()).get("origin") ?? "").startsWith("https://"),
    path: "/",
    expires: new Date(expires),
  });
  redirect("/");
}

export async function logout(): Promise<void> {
  (await cookies()).delete(SESSION_COOKIE);
  redirect("/login");
}

const ModelId = z.string().min(3).max(120).regex(/^[A-Za-z0-9._:~/-]+$/);

/** Tick or untick a model on the router's checklist. */
export async function setModelEnabled(id: string, enabled: boolean): Promise<{ ok: boolean; error?: string }> {
  const parsed = ModelId.safeParse(id);
  if (!parsed.success || typeof enabled !== "boolean") return { ok: false, error: "Unknown model." };
  try {
    await (await getHomePilot()).setModelEnabled(parsed.data, enabled);
    refresh();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: failure(err) };
  }
}

export interface AgentState {
  error: string | null;
}

/** Hand a request to the orchestrator, then open its run page (the run continues in the background). */
export async function startAgent(_prev: AgentState, form: FormData): Promise<AgentState> {
  const text = z.string().trim().min(3).max(4000).safeParse(form.get("text"));
  if (!text.success) return { error: "Describe what you want done (3 to 4000 characters)." };
  let id: string;
  try {
    id = (await (await getHomePilot()).startAgentRun(text.data)).id;
  } catch (err) {
    return { error: failure(err) };
  }
  redirect(`/agent/${encodeURIComponent(id)}`);
}

export interface KeyLimitState {
  error: string | null;
  saved?: boolean;
}

export async function setKeyLimit(_prev: KeyLimitState, form: FormData): Promise<KeyLimitState> {
  const label = z.string().regex(/^[a-z0-9]+:[a-z0-9_-]+$/).safeParse(form.get("label"));
  const raw = String(form.get("limit") ?? "").trim();
  const limit = raw === "" ? null : Number(raw);
  if (!label.success || (limit !== null && (!Number.isFinite(limit) || limit < 0 || limit > 100_000))) {
    return { error: "Enter a monthly cap in dollars, or leave it empty for no cap." };
  }
  try {
    await (await getHomePilot()).setKeyLimit(label.data, limit);
    refresh();
    return { error: null, saved: true };
  } catch (err) {
    return { error: failure(err) };
  }
}

export interface GatewayKeyState {
  error: string | null;
  /** The new key, shown once. It is never stored by the dashboard. */
  key?: string;
  name?: string;
}

const GatewayKeyName = z.string().trim().regex(/^[a-z0-9][a-z0-9_.-]{0,39}$/);

/** Make a gateway key for an app (Claude Code, a script). The key comes back once. */
export async function createGatewayKey(_prev: GatewayKeyState, form: FormData): Promise<GatewayKeyState> {
  const name = GatewayKeyName.safeParse(form.get("name"));
  const raw = String(form.get("limit") ?? "").trim();
  const limit = raw === "" ? null : Number(raw);
  if (!name.success) return { error: "Name the key with lowercase letters, digits, dots, dashes or underscores (up to 40)." };
  if (limit !== null && (!Number.isFinite(limit) || limit < 0 || limit > 100_000)) return { error: "Enter a monthly cap in dollars, or leave it empty for no cap." };
  try {
    const made = await (await getHomePilot()).createGatewayKey(name.data, limit);
    refresh();
    return { error: null, key: made.key, name: made.record.name };
  } catch (err) {
    return { error: failure(err) };
  }
}

export async function setGatewayKeyDisabled(name: string, disabled: boolean): Promise<{ ok: boolean; error?: string }> {
  const parsed = GatewayKeyName.safeParse(name);
  if (!parsed.success || typeof disabled !== "boolean") return { ok: false, error: "Unknown key." };
  try {
    await (await getHomePilot()).updateGatewayKey(parsed.data, { disabled });
    refresh();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: failure(err) };
  }
}
