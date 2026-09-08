// The Claude snapshot references this UI-only bridge status helper but omits
// it. Reuse CCB's complete implementation; no bridge connection is started by
// this module.
export * from '../../src-ccb/bridge/bridgeStatusUtil.js'
