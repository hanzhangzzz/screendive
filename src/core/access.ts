/**
 * Application access policy: default built-in denylist for credential managers
 * and OS security stores, plus user-configurable allow/deny lists.
 */

export const BUILTIN_DENIED_BUNDLES: readonly string[] = [
  'com.apple.keychainaccess',
  'com.apple.SecurityAgent',
  'com.1password.1password',
  'com.agilebits.onepassword7',
  'com.bitwarden.desktop',
  'org.keepassxc.keepassxc',
]

export interface AccessPolicyConfig {
  /** If non-empty, only bundleIds in this list may be controlled. */
  readonly allowBundles?: readonly string[]
  /** Additional bundleIds blocked from control on top of BUILTIN_DENIED_BUNDLES. */
  readonly denyBundles?: readonly string[]
}

export class AccessPolicy {
  private readonly allowSet: ReadonlySet<string> | null
  private readonly denySet: ReadonlySet<string>

  constructor(config: AccessPolicyConfig = {}) {
    this.allowSet = config.allowBundles && config.allowBundles.length > 0
      ? new Set(config.allowBundles)
      : null
    this.denySet = new Set([
      ...BUILTIN_DENIED_BUNDLES,
      ...(config.denyBundles ?? []),
    ])
  }

  isAllowed(bundleId: string): boolean {
    const id = bundleId.trim()
    if (!id) return false
    if (this.denySet.has(id)) return false
    if (this.allowSet !== null && !this.allowSet.has(id)) return false
    return true
  }

  assertAllowed(bundleId: string): void {
    if (!this.isAllowed(bundleId)) {
      throw new Error(`Access denied for application bundleId "${bundleId}" by Screendive security policy.`)
    }
  }
}
