import { diagnosticFailureClass, emitDiagnosticEvent } from "@tela/core";

// The shared structural log accepts only chatgpt_tela_* event families. Keep
// Gemini's own stages and payload-free fields under that existing contract.
export function geminiDiagnostic(stage: string, fields: Readonly<Record<string, string | number | boolean>> = {}): void {
  emitDiagnosticEvent("chatgpt_tela_gemini", stage, fields);
}

export function geminiFailureReason(error: unknown, boundary: string): string {
  if (error instanceof DOMException && error.name === "AbortError") return "aborted";
  const classified = diagnosticFailureClass(error);
  return classified === "unknown" ? `${boundary}_failed` : classified;
}
