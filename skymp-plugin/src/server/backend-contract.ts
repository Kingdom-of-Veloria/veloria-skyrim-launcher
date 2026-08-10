import type {
  AdmissionBinding,
  ChannelKeyProvider,
  SkyMpBridgeClient,
} from "@kingdoms-of-veloria/account-api/reference-skymp-adapter";

/**
 * Compile-time proof that the plugin consumes only the backend's supported
 * reference-adapter entry point rather than reaching into backend internals.
 */
export interface VeloriaBackendContract {
  readonly adapter: SkyMpBridgeClient;
  readonly admission: AdmissionBinding;
  readonly channelKeys: ChannelKeyProvider;
}
