/**
 * Phase II P4-A1 — presence projection of answerTicket / answerQuestion / answerOptions.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopPresenceExporter, projectPresenceFeed } from "../src/host/desktop-presence.ts";
import { DshSessionAlerts } from "../src/host/dsh-session-alerts.ts";
import {
  SessionAnswerTicketStore,
  sessionAnswerIssueInputForAlert,
} from "../src/host/session-answer-tickets.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* */ } } });

function trackerWith(questions: unknown[], extra: Record<string, unknown> = {}) {
  const tracker = new DshSessionAlerts({ now: () => 1_000 });
  tracker.onQuestionRequest({ sessionId: "session-1", callId: "call-1", questions, ...extra } as never);
  return tracker;
}
const ONE_Q = [{ id: "q_1", question: "要发布吗？", options: [{ label: "发布" }, { label: "取消" }], multiSelect: false }];

describe("projectPresenceFeed — answer ticket fields on eligible waiting_answer only", () => {
  it("eligible waiting_answer gets answerTicket (43 chars) and exact answerQuestion/answerOptions while openTicket stays independent", () => {
    const tracker = trackerWith(ONE_Q);
    const alert = tracker.activeItems()[0]!;
    const store = new SessionAnswerTicketStore({ now: () => 1_000, serverInstanceId: "inst-1" });
    let n = 0;
    const items = projectPresenceFeed({ sessionAlerts: tracker.activeItems() }, 1_000, {
      openTicketFor: () => "o".repeat(43),
      answerTicketFor: () => {
        const input = sessionAnswerIssueInputForAlert(alert, "sr-1", "desktop-pet")!;
        return store.issueForSlot(`slot-${n++}`, input).ticket;
      },
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.answerTicket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(item.answerQuestion).toBe("要发布吗？");
    expect(item.answerOptions).toEqual(["发布", "取消"]);
    expect(item.openTicket).toBe("o".repeat(43));
  });

  it("multi-question / multi-select / no-option / 1-option / 13-option / truncated / no-pendingRef all get no answer fields", () => {
    const shapes: unknown[][] = [
      [{ id: "q_1", question: "a", options: ["a", "b"], multiSelect: false }, { id: "q_2", question: "b", options: ["a", "b"], multiSelect: false }],
      [{ id: "q_1", question: "a", options: ["a", "b"], multiSelect: true }],
      [{ id: "q_1", question: "a", options: [], multiSelect: false }],
      [{ id: "q_1", question: "a", options: ["a"], multiSelect: false }],
      [{ id: "q_1", question: "a", options: Array.from({ length: 13 }, (_, i) => `o${i}`), multiSelect: false }],
      [{ id: "q_1", question: "题".repeat(500), options: ["a", "b"], multiSelect: false }],
    ];
    for (const [shapeIndex, questions] of shapes.entries()) {
      const tracker = trackerWith(questions);
      const alert = tracker.activeItems()[0]!;
      const items = projectPresenceFeed({ sessionAlerts: tracker.activeItems() }, 1_000, {
        openTicketFor: () => "o".repeat(43),
        answerTicketFor: () => { const input = sessionAnswerIssueInputForAlert(alert, "sr-1", "desktop-pet"); return input ? "ticket" : undefined; },
      });
      expect(items[0]!.answerTicket, `shape ${shapeIndex}`).toBeUndefined();
      expect(items[0]!.answerQuestion).toBeUndefined();
      expect(items[0]!.answerOptions).toBeUndefined();
      expect(items[0]!.openTicket).toBe("o".repeat(43));
    }
    const noRef = new DshSessionAlerts({ now: () => 1_000 });
    noRef.onQuestionRequest({ sessionId: "session-1", questions: ONE_Q } as never);
    const item = projectPresenceFeed({ sessionAlerts: noRef.activeItems() }, 1_000, {
      answerTicketFor: () => "should-not-be-used",
    })[0]!;
    expect(item.answerTicket).toBeUndefined();
  });

  it("with no answerTicketFor callback the output is byte-identical to before (no new keys)", () => {
    const tracker = trackerWith(ONE_Q);
    const before = projectPresenceFeed({ sessionAlerts: tracker.activeItems() }, 1_000);
    expect(JSON.stringify(before)).not.toContain("answerTicket");
    expect(JSON.stringify(before)).not.toContain("answerQuestion");
    expect(JSON.stringify(before)).not.toContain("answerOptions");
  });

  it("XSS-looking option text is carried verbatim as plain data (no markup interpretation here)", () => {
    const xss = '<img src=x onerror=alert(1)>';
    const tracker = trackerWith([{ id: "q_1", question: xss, options: [{ label: xss }, { label: "正常" }], multiSelect: false }]);
    const alert = tracker.activeItems()[0]!;
    const items = projectPresenceFeed({ sessionAlerts: tracker.activeItems() }, 1_000, {
      answerTicketFor: () => sessionAnswerIssueInputForAlert(alert, "sr-1", "desktop-pet") ? "t".repeat(43) : undefined,
    });
    expect(items[0]!.answerQuestion).toBe(xss);
    expect(items[0]!.answerOptions).toEqual([xss, "正常"]);
  });
});

describe("DesktopPresenceExporter — answer ticket snapshot stability", () => {
  it("same alert revision yields the same answerTicket on repeated refresh and sourceRevision is unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-answer-presence-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const tracker = trackerWith(ONE_Q);
    const store = new SessionAnswerTicketStore({ now: () => 1_000, serverInstanceId: "inst-presence" });
    const exporter = new DesktopPresenceExporter({
      stateDirectory: dir, port: 0, now: () => 1_000, pollIntervalMs: 50_000,
      feed: () => ({ sessionAlerts: tracker.activeItems() }),
      sessionAnswerTickets: store, serverInstanceId: "inst-presence",
    });
    cleanups.push(() => exporter.stop());
    const address = await exporter.start();
    const token = (JSON.parse(readFileSync(exporter.pairingFile, "utf8")) as { token: string }).token;
    const auth = { Authorization: `Bearer ${token}` };
    void address;
    exporter.refresh();
    const snap1 = await (await fetch(`${address.baseUrl}/v1/snapshot`, { headers: auth })).json() as any;
    const item1 = snap1.items.find((i: any) => i.kind === "question");
    expect(item1.answerTicket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    exporter.refresh();
    const snap2 = await (await fetch(`${address.baseUrl}/v1/snapshot`, { headers: auth })).json() as any;
    const item2 = snap2.items.find((i: any) => i.kind === "question");
    expect(item2.answerTicket).toBe(item1.answerTicket);
    expect(item2.sourceRevision).toBe(item1.sourceRevision);
  });
});
