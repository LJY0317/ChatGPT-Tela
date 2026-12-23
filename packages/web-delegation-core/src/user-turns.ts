import { randomUUID } from "node:crypto";
import type { DelegationTurn } from "./index";

/** A question the user sent in a delegated conversation, with the answer when it was readable. */
export interface UserConversationTurn {
  readonly prompt: string;
  readonly answer?: string;
}

const SHOWN_TURNS = 5;
const SHOWN_CHARACTERS = 4000;

/** Recorded like any submitted turn, so later page checks expect it at its place. */
export function recordUserTurns(sessionId: string, turns: readonly UserConversationTurn[], at: string): DelegationTurn[] {
  return turns.map(({ prompt, answer }) => ({
    id: "user:" + randomUUID(), sessionId, author: "user", prompt, submissionState: "submitted",
    status: answer === undefined ? "cancelled" : "completed", ...(answer === undefined ? {} : { answer }),
    createdAt: at, updatedAt: at, completedAt: at,
  }));
}

/** What the user added between this turn and the last request that Tela delivered before it. */
export function userTurnsBefore(turns: readonly DelegationTurn[], turnId: string): readonly UserConversationTurn[] {
  const found: DelegationTurn[] = [];
  for (let index = turns.findIndex(turn => turn.id === turnId) - 1; index >= 0; index--) {
    const turn = turns[index]!;
    if (turn.author === "user") found.unshift(turn);
    else if (turn.submissionState !== "not_submitted") break;
  }
  return found;
}

/** Tells the caller what the user added, without suggesting that anything is wrong. */
export function describeUserTurns(turns: readonly UserConversationTurn[], fullText?: string) {
  if (!turns.length) return undefined;
  let shortened = turns.length > SHOWN_TURNS;
  const shorten = (text: string) => {
    const characters = Array.from(text);
    if (characters.length <= SHOWN_CHARACTERS) return text;
    shortened = true;
    return characters.slice(0, SHOWN_CHARACTERS - 1).join("") + "…";
  };
  const shown = turns.slice(-SHOWN_TURNS).map(({ prompt, answer }) => ({
    prompt: shorten(prompt), ...(answer === undefined ? {} : { answer: shorten(answer) }) }));
  return {
    message: `The user also wrote in this conversation ${turns.length === 1 ? "once" : `${turns.length} times`} since your previous request. The conversation includes it and can still be continued.`,
    count: turns.length, turns: shown,
    ...(shortened && fullText ? { fullText } : {}),
  };
}
