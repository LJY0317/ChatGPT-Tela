import { allowsLocalChatCapability, LocalChatPermissionError, type LocalChatPermissionMode, type ServiceRuntimeDescriptor } from "@tela/service-protocol";
import {
  ChatServiceClient,
  descriptorForService,
} from "@tela/service-protocol/client";
import { dynamicBackendCall } from "./dynamic-backend-call";

export type ChatDescriptorResolver = (
) => ServiceRuntimeDescriptor | undefined | Promise<ServiceRuntimeDescriptor | undefined>;

export class DynamicChatBackend {
  readonly #resolveDescriptor: ChatDescriptorResolver;

  constructor(resolveDescriptor: ChatDescriptorResolver, readonly localPermissionMode?: LocalChatPermissionMode) {
    this.#resolveDescriptor = resolveDescriptor;
  }

  async call(capability: string, arguments_: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown> {
    return dynamicBackendCall({
      service: "chat",
      resolveClient: async () => {
        const descriptor = await this.#resolveDescriptor();
        return descriptor ? new ChatServiceClient(descriptorForService(descriptor, "chat"), this.localPermissionMode) : undefined;
      },
      operation: client => client.call(capability, arguments_, signal),
    });
  }

  async #catalog() {
    return dynamicBackendCall({
      service: "chat",
      resolveClient: async () => {
        const descriptor = await this.#resolveDescriptor();
        return descriptor ? new ChatServiceClient(descriptorForService(descriptor, "chat")) : undefined;
      },
      operation: client => client.capabilityCatalog(),
    });
  }

  async inventory(query = "") {
    const mode = this.localPermissionMode ?? "full";
    const needle = query.trim().toLowerCase();
    return (await this.#catalog()).filter(item => allowsLocalChatCapability(mode, item.capability, item.semantics)
      && (!needle || item.capability.toLowerCase().includes(needle) || item.description.toLowerCase().includes(needle)));
  }

  /** Resolve an explicit named call without advertising denied capabilities.
   * Preserve structured denial for stale clients that still know a tool name. */
  async resolveCapability(capability: string) {
    const contract = (await this.#catalog()).find(item => item.capability === capability);
    const mode = this.localPermissionMode ?? "full";
    if (contract && !allowsLocalChatCapability(mode, capability, contract.semantics)) throw new LocalChatPermissionError(mode);
    return contract;
  }
}
