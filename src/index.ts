/**
 * @typetorch/framework: hot-swappable modules (DI, lifecycle, troves), guarded networking and the in-game dev menu.
 * Ships inside every artifact, so each generation runs its own fresh copy.
 */

export { Module } from "./module";
export type {
	BuildInfo,
	ModuleContext,
	ModuleHelpers,
	OnInit,
	OnPhysics,
	OnPlayerAdded,
	OnRender,
	OnStart,
	OnStop,
	OnTick,
} from "./module";
export { Controller, Service } from "./decorators";
export type { ModuleConfig } from "./decorators";
// The runtime of @typetorch/transformer: generated code imports Reflect (and t) from here; games write user macros
// with Modding (`/** @metadata macro */ function f<T>(guard?: Modding.Generic<T, "guard">)`).
export { Modding, Reflect, t } from "./reflection";
export type { AbstractConstructor, ClassDescriptor, Constructor, MethodDescriptor, PropertyDescriptor } from "./reflection";
export { startClient, startServer } from "./runtime/start";
export type { StartOptions, StopGeneration } from "./runtime/start";
// Module lookup outside constructor injection (Flamework's Dependency<T>()), and Lazy<T> to break cycles.
export { Dependency, Lazy } from "./runtime/dependency";
export type { PlainData } from "./plain-data";
export type { PlayerState } from "./runtime/player-state";
export { TypeTorch } from "./typetorch";
export type { BranchChange, TypeTorchApi, TypeTorchFeatures } from "./typetorch";
export type { MessageSource, MessagingApi, MessagingSubscribeOptions } from "./messaging";
// Live debug (plans/34): game-defined read-only commands and streams for the explorer, custom Fleet columns.
export { fleet, remoteDebug } from "./live-debug";
export type {
	DebugCommandArgs,
	DebugCommandOptions,
	DebugStreamOptions,
	FleetApi,
	FleetColumnOptions,
	FleetColumnValue,
	RemoteDebugApi,
} from "./live-debug";
// Twin (plans/41): what `typetorch twin <jobId>` copies from a live server besides the persist store.
export { twin } from "./twin";
export type { TwinApi, TwinHook } from "./twin";
export type { GameServer, ServerListOptions } from "./servers";
export type { LiveConfig, LiveConfigOptions, LiveEvent, LiveEvents } from "./settings";
export type { Notifications, NotifyOpen, OptInResult, WantOptions } from "./notifications/api";
export type {
	Feedback,
	FeedbackConfig,
	FeedbackContextValue,
	FeedbackInput,
	FeedbackRefusal,
	FeedbackResult,
	FeedbackScale,
	FeedbackScaleType,
} from "./feedback/api";
export { observePlayers } from "./players";
export { createNetwork, setNetworkLimits } from "./net";
// @flamework/networking names on the same network, for migrating Flamework games (guides/from-flamework.md).
export { createFlameworkCompat } from "./net/compat";
export type {
	FlameworkClientEvents,
	FlameworkClientFunctions,
	FlameworkCompat,
	FlameworkCompatConfig,
	FlameworkServerEvents,
	FlameworkServerFunctions,
} from "./net/compat";
export type {
	ClientNetwork,
	ClientReceiver,
	ClientSender,
	GuardTree,
	LeafLimits,
	Network,
	ProperReturns,
	ServerNetwork,
	ServerReceiver,
	ServerSender,
} from "./net";
export type {
	ArtifactEntry,
	ArtifactInfo,
	BranchInfo,
	Channel,
	ClientKernel,
	DebugDeclarations,
	DebugDeclareResult,
	DetachedStatus,
	DevInfo,
	GameMessageMeta,
	GenerationHistoryEntry,
	GenerationStart,
	Kernel,
	KernelSettings,
	KernelStatus,
	LogEntry,
	MessageTarget,
	MessagingPublishOptions,
	MessagingPublishReport,
	MessagingStatus,
	NewServerReport,
	PendingUpdate,
	ReserveServerOptions,
	ReserveServerReport,
	PreviousGeneration,
	RemoteDebugCaller,
	Role,
	SettingsStatus,
	ServerKernel,
	ServerType,
	StartReason,
	SwapOutInfo,
	SwapReport,
} from "./kernel";
export { bump, isRealFrame, observeElement, popIn, popOut, PopupQueue } from "./ui";
export { hotAsset } from "./assets/hot-asset";
// Analytics (plans/16): optional, nothing runs until `new AnalyticsEngine()`.
export { AnalyticsEngine } from "./analytics/engine";
export { replay } from "./analytics/replay";
export type { ReplayApi } from "./analytics/replay";
export type {
	AnalyticsEventOptions,
	AnalyticsOptions,
	AnalyticsProps,
	AnalyticsPurchase,
	AnalyticsSettings,
	AnalyticsStats,
	AnalyticsValue,
	DeployReport,
	DeviceKind,
	EventKind,
	EventRow,
	ExperimentOverride,
	ExtendedSettings,
	ExtendedStreams,
	FleetStatus,
	RecordingRow,
} from "./analytics/schema";
export type { HotAsset } from "./assets/hot-asset";
export type { AssetEntry, AssetSource, AssetStatus, AssetSyncReport } from "./assets/manifest";
