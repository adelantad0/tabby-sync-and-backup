import { Injectable, Optional } from '@angular/core'
import { ConfigService, VaultService } from 'tabby-core'
import {
    CORE_TABBY_CONFIG_KEYS,
    PluginSettingConflictInfo,
    SyncDeviceState,
    SyncProfileEntry,
    SyncProfileGroupEntry,
    SyncPluginSettingEntry,
    SyncVaultState,
    SyncMergeResult,
} from '../models/sync.model'
import { DeviceIdentityService } from './device-identity.service'

const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days

@Injectable({ providedIn: 'root' })
export class SyncMergerService {
    constructor(
        private config: ConfigService,
        private deviceIdentity: DeviceIdentityService,
        @Optional() private vault?: VaultService,
    ) {}

    /**
     * Discover top-level third-party plugin configuration keys in `config.store`,
     * excluding Tabby core keys and `syncAndBackup`.
     */
    getDiscoverablePluginKeys(): string[] {
        const store = this.config.store
        if (!store || typeof store !== 'object') return []

        return Object.keys(store)
            .filter(key => {
                if (CORE_TABBY_CONFIG_KEYS.has(key) || key.startsWith('_')) {
                    return false
                }
                const val = store[key]
                return val !== undefined && val !== null && typeof val !== 'function'
            })
            .sort((a, b) => a.localeCompare(b))
    }

    /**
     * Safely write a third-party plugin's settings into Tabby's `config.store`.
     * Handles `ConfigProxy` structural keys that expose only a getter (`get: () => proxy`)
     * by recursively assigning nested properties instead of reassigning the getter-only root.
     */
    applyPluginSettingToConfigStore(pluginKey: string, data: any): void {
        const cloned = JSON.parse(JSON.stringify(data))
        this.assignConfigProperty(this.config.store, pluginKey, cloned)
    }

    private assignConfigProperty(target: any, key: string, value: any): void {
        if (!target || typeof target !== 'object') return

        const descriptor = Object.getOwnPropertyDescriptor(target, key)
        const isGetterOnly = !!(descriptor && descriptor.get && !descriptor.set)

        if (isGetterOnly) {
            const existing = target[key]
            if (
                existing &&
                typeof existing === 'object' &&
                !Array.isArray(existing) &&
                value &&
                typeof value === 'object' &&
                !Array.isArray(value)
            ) {
                for (const existingKey of Object.keys(existing)) {
                    // Never overwrite ConfigProxy internal methods (__getValue, __setValue, __getDefault, __cleanup)
                    if (existingKey.startsWith('__')) continue
                    const existingVal = existing[existingKey]
                    if (typeof existingVal === 'function') continue
                    if (!(existingKey in value)) {
                        const subDesc = Object.getOwnPropertyDescriptor(existing, existingKey)
                        if (!subDesc || subDesc.set) {
                            existing[existingKey] = undefined
                        } else if (subDesc.configurable) {
                            delete existing[existingKey]
                        }
                    }
                }
                for (const [subKey, subVal] of Object.entries(value)) {
                    this.assignConfigProperty(existing, subKey, subVal)
                }
                return
            }

            const rawStore = (this.config as any)._store
            if (rawStore && typeof rawStore === 'object') {
                rawStore[key] = value
            }
            return
        }

        target[key] = value
    }

    /**
     * Build the local device's current SyncDeviceState from Tabby config.store
     */
    buildLocalDeviceState(previousState?: SyncDeviceState | null): SyncDeviceState {
        const deviceId = this.deviceIdentity.getDeviceId()
        const deviceName = this.deviceIdentity.getDeviceName()
        const platform = this.deviceIdentity.getPlatform()

        const currentProfiles: any[] = (this.config.store.profiles || []).filter((p: any) => !p.isBuiltin)
        const currentGroups: any[] = (this.config.store.groups || this.config.store.profileGroups || [])

        const profileEntries: Record<string, SyncProfileEntry> = {}
        const groupEntries: Record<string, SyncProfileGroupEntry> = {}

        const prevProfiles = previousState?.profiles || {}
        const prevGroups = previousState?.profileGroups || {}

        // 1. Process current local profiles
        for (const profile of currentProfiles) {
            if (!profile || !profile.id) continue
            const contentHash = this.deviceIdentity.hashContent(profile)
            const prev = prevProfiles[profile.id]

            if (!prev) {
                // New local profile
                profileEntries[profile.id] = {
                    rev: 1,
                    baseRev: 0,
                    contentHash,
                    deleted: false,
                    data: profile,
                }
            } else if (prev.deleted) {
                // Resurrected / re-created locally after previous deletion
                profileEntries[profile.id] = {
                    rev: (prev.rev || 0) + 1,
                    baseRev: prev.rev || 0,
                    contentHash,
                    deleted: false,
                    data: profile,
                }
            } else if (prev.contentHash === contentHash) {
                // Unchanged
                profileEntries[profile.id] = {
                    rev: prev.rev || 1,
                    baseRev: prev.baseRev || 0,
                    contentHash,
                    deleted: false,
                    data: profile,
                }
            } else {
                // Edited locally
                profileEntries[profile.id] = {
                    rev: (prev.rev || 1) + 1,
                    baseRev: prev.rev || 1,
                    contentHash,
                    deleted: false,
                    data: profile,
                }
            }
        }

        // 2. Process tombstones for locally deleted profiles
        for (const [id, prev] of Object.entries(prevProfiles)) {
            if (profileEntries[id]) continue // Still exists

            const isExpired = prev.deletedAt && (Date.now() - prev.deletedAt > TOMBSTONE_TTL_MS)
            if (isExpired) continue // Garbage collected

            if (prev.deleted) {
                // Keep existing tombstone
                profileEntries[id] = {
                    ...prev,
                }
            } else {
                // Newly deleted locally
                profileEntries[id] = {
                    rev: (prev.rev || 1) + 1,
                    baseRev: prev.rev || 1,
                    contentHash: '',
                    deleted: true,
                    deletedAt: Date.now(),
                    data: null,
                }
            }
        }

        // 3. Process current local profile groups
        for (const group of currentGroups) {
            if (!group) continue
            if (!group.id && group.name) {
                group.id = group.name
            }
            if (!group.id) continue
            const contentHash = this.deviceIdentity.hashContent(group)
            const prev = prevGroups[group.id]

            if (!prev) {
                groupEntries[group.id] = {
                    rev: 1,
                    baseRev: 0,
                    contentHash,
                    deleted: false,
                    data: group,
                }
            } else if (prev.deleted) {
                groupEntries[group.id] = {
                    rev: (prev.rev || 0) + 1,
                    baseRev: prev.rev || 0,
                    contentHash,
                    deleted: false,
                    data: group,
                }
            } else if (prev.contentHash === contentHash) {
                groupEntries[group.id] = {
                    rev: prev.rev || 1,
                    baseRev: prev.baseRev || 0,
                    contentHash,
                    deleted: false,
                    data: group,
                }
            } else {
                groupEntries[group.id] = {
                    rev: (prev.rev || 1) + 1,
                    baseRev: prev.rev || 1,
                    contentHash,
                    deleted: false,
                    data: group,
                }
            }
        }

        // 4. Process tombstones for locally deleted groups
        for (const [id, prev] of Object.entries(prevGroups)) {
            if (groupEntries[id]) continue
            const isExpired = prev.deletedAt && (Date.now() - prev.deletedAt > TOMBSTONE_TTL_MS)
            if (isExpired) continue

            if (prev.deleted) {
                groupEntries[id] = { ...prev }
            } else {
                groupEntries[id] = {
                    rev: (prev.rev || 1) + 1,
                    baseRev: prev.rev || 1,
                    contentHash: '',
                    deleted: true,
                    deletedAt: Date.now(),
                    data: null,
                }
            }
        }

        // 5. Process Tabby Vault state
        let vaultState: SyncVaultState | undefined = undefined
        const isVaultSyncEnabled = !!this.config.store?.syncAndBackup?.syncVault
        if (isVaultSyncEnabled) {
            const rawVault = this.config.store.vault
            const hasLocalVault = !!(
                rawVault &&
                typeof rawVault === 'object' &&
                rawVault.contents &&
                rawVault.iv &&
                rawVault.keySalt
            )

            const prevVault = previousState?.vault

            if (hasLocalVault) {
                const vaultHash = this.deviceIdentity.hashContent({
                    version: rawVault.version,
                    contents: rawVault.contents,
                    keySalt: rawVault.keySalt,
                    iv: rawVault.iv,
                })

                let vaultRev = 1
                let vaultBaseRev = 0
                let vaultUpdatedAt = new Date().toISOString()

                if (!prevVault) {
                    vaultRev = 1
                    vaultBaseRev = 0
                    vaultUpdatedAt = new Date().toISOString()
                } else if (prevVault.contentHash === vaultHash && prevVault.enabled) {
                    vaultRev = prevVault.rev || 1
                    vaultBaseRev = prevVault.baseRev || 0
                    vaultUpdatedAt = prevVault.updatedAt || new Date().toISOString()
                } else {
                    vaultRev = (prevVault.rev || 1) + 1
                    vaultBaseRev = prevVault.rev || 1
                    vaultUpdatedAt = new Date().toISOString()
                }

                vaultState = {
                    enabled: true,
                    rev: vaultRev,
                    baseRev: vaultBaseRev,
                    contentHash: vaultHash,
                    updatedAt: vaultUpdatedAt,
                    data: {
                        version: rawVault.version || 1,
                        contents: rawVault.contents,
                        keySalt: rawVault.keySalt,
                        iv: rawVault.iv,
                    },
                }
            } else if (prevVault && prevVault.enabled) {
                // Was previously enabled, now disabled or erased locally
                vaultState = {
                    enabled: false,
                    rev: (prevVault.rev || 1) + 1,
                    baseRev: prevVault.rev || 1,
                    contentHash: '',
                    updatedAt: new Date().toISOString(),
                    data: null,
                }
            }
        }

        // 6. Process third-party plugin settings
        let pluginSettingsState: Record<string, SyncPluginSettingEntry> | undefined = undefined
        const isPluginSyncEnabled = !!this.config.store?.syncAndBackup?.syncPluginSettings
        if (isPluginSyncEnabled) {
            pluginSettingsState = {}
            const excludedKeys = new Set<string>(this.config.store?.syncAndBackup?.excludedPluginKeys || [])
            const prevPluginSettings = previousState?.pluginSettings || {}

            for (const pluginKey of this.getDiscoverablePluginKeys()) {
                if (excludedKeys.has(pluginKey)) continue

                let clonedData: any
                try {
                    clonedData = JSON.parse(JSON.stringify(this.config.store[pluginKey]))
                } catch {
                    continue
                }

                const contentHash = this.deviceIdentity.hashContent(clonedData)
                const prev = prevPluginSettings[pluginKey]

                if (!prev) {
                    pluginSettingsState[pluginKey] = {
                        rev: 1,
                        baseRev: 0,
                        baseHash: '',
                        contentHash,
                        updatedAt: new Date().toISOString(),
                        data: clonedData,
                    }
                } else if (prev.contentHash === contentHash) {
                    pluginSettingsState[pluginKey] = {
                        rev: prev.rev || 1,
                        baseRev: prev.baseRev || 0,
                        baseHash: prev.baseHash || '',
                        resolvedRemoteHashes: prev.resolvedRemoteHashes ? [...prev.resolvedRemoteHashes] : undefined,
                        contentHash,
                        updatedAt: prev.updatedAt || new Date().toISOString(),
                        data: clonedData,
                    }
                } else {
                    pluginSettingsState[pluginKey] = {
                        rev: (prev.rev || 1) + 1,
                        baseRev: prev.rev || 1,
                        baseHash: prev.contentHash || '',
                        resolvedRemoteHashes: prev.resolvedRemoteHashes ? [...prev.resolvedRemoteHashes] : undefined,
                        contentHash,
                        updatedAt: new Date().toISOString(),
                        data: clonedData,
                    }
                }
            }
        }

        return {
            formatVersion: 1,
            deviceId,
            deviceName,
            platform,
            updatedAt: new Date().toISOString(),
            profiles: profileEntries,
            profileGroups: groupEntries,
            vault: vaultState,
            pluginSettings: pluginSettingsState,
        }
    }

    /**
     * Merge remote cluster states into local state and update Tabby config.store.
     * Guarantees zero data loss via Lamport revisions and safe conflict forks.
     */
    async mergeClusterStates(
        localState: SyncDeviceState,
        remoteStates: SyncDeviceState[],
    ): Promise<{ mergedState: SyncDeviceState; result: SyncMergeResult }> {
        const result: SyncMergeResult = {
            profilesAdded: 0,
            profilesUpdated: 0,
            profilesDeleted: 0,
            conflictsCreated: 0,
            groupsAdded: 0,
            groupsUpdated: 0,
            groupsDeleted: 0,
            vaultUpdated: false,
            pluginSettingsUpdated: 0,
            themesUpdated: 0,
        }

        // Working copy of merged state
        const mergedState: SyncDeviceState = JSON.parse(JSON.stringify(localState))
        const localProfiles: any[] = [...(this.config.store.profiles || [])]
        const localGroups: any[] = [...(this.config.store.groups || this.config.store.profileGroups || [])]

        // Filter out self device state
        const peerStates = remoteStates.filter(s => s && s.deviceId && s.deviceId !== localState.deviceId)

        // -------------------------------------------------------------
        // A. MERGE PROFILES
        // -------------------------------------------------------------
        for (const peerState of peerStates) {
            for (const [profileId, remoteEntry] of Object.entries(peerState.profiles || {})) {
                const localIndex = localProfiles.findIndex(p => p && p.id === profileId)
                const localEntry = mergedState.profiles[profileId]

                if (remoteEntry.deleted) {
                    // Remote says: DELETED
                    if (localIndex !== -1) {
                        const localRev = localEntry?.rev || 0
                        if (remoteEntry.rev >= localRev) {
                            // Remote deletion is authoritative or concurrent
                            localProfiles.splice(localIndex, 1)
                            mergedState.profiles[profileId] = {
                                rev: remoteEntry.rev,
                                baseRev: remoteEntry.baseRev,
                                contentHash: '',
                                deleted: true,
                                deletedAt: remoteEntry.deletedAt || Date.now(),
                                data: null,
                            }
                            result.profilesDeleted++
                        }
                        // If localRev > remoteEntry.rev: local edit after deletion, keep local
                    } else {
                        // Already not present locally, record tombstone if newer
                        if (!localEntry || remoteEntry.rev > localEntry.rev) {
                            mergedState.profiles[profileId] = {
                                rev: remoteEntry.rev,
                                baseRev: remoteEntry.baseRev,
                                contentHash: '',
                                deleted: true,
                                deletedAt: remoteEntry.deletedAt || Date.now(),
                                data: null,
                            }
                        }
                    }
                } else {
                    // Remote says: ACTIVE
                    if (localIndex === -1) {
                        // Profile does NOT exist locally
                        if (localEntry && localEntry.deleted && localEntry.rev >= remoteEntry.rev) {
                            // Local deletion is authoritative, ignore older remote active
                            continue
                        }

                        // Add new profile from remote
                        localProfiles.push(remoteEntry.data)
                        mergedState.profiles[profileId] = { ...remoteEntry }
                        result.profilesAdded++
                    } else {
                        // Profile DOES exist locally
                        const currentLocalProfile = localProfiles[localIndex]
                        const localHash = localEntry?.contentHash || this.deviceIdentity.hashContent(currentLocalProfile)

                        if (localHash === remoteEntry.contentHash) {
                            // Identical content, fast forward rev
                            if (localEntry) {
                                localEntry.rev = Math.max(localEntry.rev, remoteEntry.rev)
                            }
                        } else {
                            // Content differs! Compare Lamport revisions
                            const localRev = localEntry?.rev || 1
                            const localBase = localEntry?.baseRev || 0
                            const remoteRev = remoteEntry.rev
                            const remoteBase = remoteEntry.baseRev

                            if (remoteRev > localRev && remoteBase >= localRev) {
                                // Fast-forward: remote is strictly newer ancestor
                                localProfiles[localIndex] = remoteEntry.data
                                mergedState.profiles[profileId] = { ...remoteEntry }
                                result.profilesUpdated++
                            } else if (localRev > remoteRev && localBase >= remoteRev) {
                                // Fast-forward: local is strictly newer ancestor, keep local
                            } else {
                                // CONFLICT: parallel offline edits!
                                const conflictSuffix = `Conflict from ${peerState.deviceName || 'Remote'}`
                                const conflictId = `${profileId}-conflict-${peerState.deviceId.substring(0, 8)}`

                                const existingConflict = localProfiles.find(p => p && p.id === conflictId)
                                if (!existingConflict) {
                                    const conflictProfile = JSON.parse(JSON.stringify(remoteEntry.data))
                                    conflictProfile.id = conflictId
                                    conflictProfile.name = `${conflictProfile.name || 'Profile'} (${conflictSuffix})`

                                    localProfiles.push(conflictProfile)
                                    mergedState.profiles[conflictId] = {
                                        rev: 1,
                                        baseRev: 0,
                                        contentHash: this.deviceIdentity.hashContent(conflictProfile),
                                        deleted: false,
                                        data: conflictProfile,
                                    }
                                    result.conflictsCreated++
                                }
                            }
                        }
                    }
                }
            }
        }

        // -------------------------------------------------------------
        // B. MERGE PROFILE GROUPS
        // -------------------------------------------------------------
        for (const peerState of peerStates) {
            for (const [groupId, remoteEntry] of Object.entries(peerState.profileGroups || {})) {
                const localIndex = localGroups.findIndex(g => g && g.id === groupId)
                const localEntry = mergedState.profileGroups?.[groupId]

                if (!mergedState.profileGroups) {
                    mergedState.profileGroups = {}
                }

                if (remoteEntry.deleted) {
                    if (localIndex !== -1) {
                        const localRev = localEntry?.rev || 0
                        if (remoteEntry.rev >= localRev) {
                            localGroups.splice(localIndex, 1)
                            mergedState.profileGroups[groupId] = {
                                rev: remoteEntry.rev,
                                baseRev: remoteEntry.baseRev,
                                contentHash: '',
                                deleted: true,
                                deletedAt: remoteEntry.deletedAt || Date.now(),
                                data: null,
                            }
                            result.groupsDeleted++
                        }
                    }
                } else {
                    if (localIndex === -1) {
                        if (localEntry && localEntry.deleted && localEntry.rev >= remoteEntry.rev) {
                            continue
                        }
                        localGroups.push(remoteEntry.data)
                        mergedState.profileGroups[groupId] = { ...remoteEntry }
                        result.groupsAdded++
                    } else {
                        const localHash = localEntry?.contentHash || this.deviceIdentity.hashContent(localGroups[localIndex])
                        if (localHash === remoteEntry.contentHash) {
                            if (localEntry) {
                                localEntry.rev = Math.max(localEntry.rev, remoteEntry.rev)
                            }
                        } else if (remoteEntry.rev > (localEntry?.rev || 0)) {
                            localGroups[localIndex] = remoteEntry.data
                            mergedState.profileGroups[groupId] = { ...remoteEntry }
                            result.groupsUpdated++
                        }
                    }
                }
            }
        }

        // -------------------------------------------------------------
        // C. MERGE VAULT (with Anti-Clobbering / Zero-Wipe Protection)
        // -------------------------------------------------------------
        const isVaultSyncEnabled = !!this.config.store?.syncAndBackup?.syncVault
        if (isVaultSyncEnabled) {
            const currentLocalVault = this.config.store.vault
            const hasLocalVault = !!(
                currentLocalVault &&
                typeof currentLocalVault === 'object' &&
                currentLocalVault.contents &&
                currentLocalVault.iv &&
                currentLocalVault.keySalt
            )

            for (const peerState of peerStates) {
                const remoteVault = peerState.vault
                if (!remoteVault) continue

                // CIRCUIT BREAKER 1: If remote vault is disabled/empty/null, but local has a valid vault,
                // NEVER CLOBBER local vault! Skip to prevent wiping out data.
                if (!remoteVault.enabled || !remoteVault.data) {
                    if (hasLocalVault) {
                        console.warn(
                            `[tabby-sync-and-backup] Peer "${peerState.deviceName || peerState.deviceId}" has no active vault. Preserving local vault from clobbering.`
                        )
                    }
                    continue
                }

                // CIRCUIT BREAKER 2: Integrity & sanity check on remote vault structure
                const remoteData = remoteVault.data
                const isValidRemoteStructure = !!(
                    remoteData &&
                    typeof remoteData === 'object' &&
                    typeof remoteData.contents === 'string' &&
                    remoteData.contents.trim().length > 0 &&
                    typeof remoteData.iv === 'string' &&
                    remoteData.iv.trim().length > 0 &&
                    typeof remoteData.keySalt === 'string' &&
                    remoteData.keySalt.trim().length > 0
                )

                if (!isValidRemoteStructure) {
                    console.warn(
                        `[tabby-sync-and-backup] Peer "${peerState.deviceName || peerState.deviceId}" published malformed vault data. Rejecting remote vault.`
                    )
                    continue
                }

                const localVaultEntry = mergedState.vault
                const localHash = localVaultEntry?.contentHash || (hasLocalVault ? this.deviceIdentity.hashContent({
                    version: currentLocalVault.version,
                    contents: currentLocalVault.contents,
                    keySalt: currentLocalVault.keySalt,
                    iv: currentLocalVault.iv,
                }) : '')

                if (localHash === remoteVault.contentHash) {
                    // Identical contents, fast-forward rev
                    if (localVaultEntry) {
                        localVaultEntry.rev = Math.max(localVaultEntry.rev || 1, remoteVault.rev || 1)
                    }
                } else if (!hasLocalVault) {
                    // Local machine had no vault, adopt remote vault safely!
                    console.log(`[tabby-sync-and-backup] Adopting vault from peer "${peerState.deviceName || peerState.deviceId}" (rev ${remoteVault.rev})`)
                    this.config.store.vault = {
                        version: remoteData.version || 1,
                        contents: remoteData.contents,
                        keySalt: remoteData.keySalt,
                        iv: remoteData.iv,
                    }
                    try {
                        this.vault?.setStore(this.config.store.vault)
                    } catch (e) {
                        console.warn('[tabby-sync-and-backup] Could not update runtime vault store:', e)
                    }
                    mergedState.vault = { ...remoteVault }
                    result.vaultUpdated = true
                } else {
                    // Both have vault data, compare Lamport revisions
                    const localRev = localVaultEntry?.rev || 1
                    const remoteRev = remoteVault.rev || 1

                    const localBase = localVaultEntry?.baseRev || 0
                    const remoteBase = remoteVault.baseRev || 0

                    if (remoteRev > localRev && remoteBase >= localRev) {
                        // Fast-forward: remote is strictly newer ancestor
                        console.log(
                            `[tabby-sync-and-backup] Remote vault from "${peerState.deviceName || peerState.deviceId}" is newer ancestor (rev ${remoteRev} > ${localRev}). Updating local vault.`
                        )
                        this.config.store.vault = {
                            version: remoteData.version || 1,
                            contents: remoteData.contents,
                            keySalt: remoteData.keySalt,
                            iv: remoteData.iv,
                        }
                        try {
                            this.vault?.setStore(this.config.store.vault)
                        } catch (e) {
                            console.warn('[tabby-sync-and-backup] Could not update runtime vault store:', e)
                        }
                        mergedState.vault = { ...remoteVault }
                        result.vaultUpdated = true
                    } else if (localRev > remoteRev && localBase >= remoteRev) {
                        // Fast-forward: local is strictly newer ancestor, keep local
                        console.log(
                            `[tabby-sync-and-backup] Local vault is newer ancestor than peer "${peerState.deviceName || peerState.deviceId}" (local rev ${localRev} > remote rev ${remoteRev}). Keeping local.`
                        )
                    } else {
                        // Concurrent conflict (independent initial vaults or parallel offline edits)
                        console.warn(
                            `[tabby-sync-and-backup] Vault conflict detected with peer "${peerState.deviceName || peerState.deviceId}". Local rev ${localRev}, Remote rev ${remoteRev}.`
                        )
                        result.vaultConflict = {
                            localDeviceName: localState.deviceName,
                            remoteDeviceId: peerState.deviceId,
                            remoteDeviceName: peerState.deviceName || peerState.deviceId,
                            localUpdatedAt: localVaultEntry?.updatedAt,
                            remoteUpdatedAt: remoteVault.updatedAt,
                            remoteVault,
                        }
                    }
                }
            }
        }

        // -------------------------------------------------------------
        // D. MERGE THIRD-PARTY PLUGIN SETTINGS
        // -------------------------------------------------------------
        const isPluginSyncEnabled = !!this.config.store?.syncAndBackup?.syncPluginSettings
        if (isPluginSyncEnabled) {
            const excludedKeys = new Set<string>(this.config.store?.syncAndBackup?.excludedPluginKeys || [])
            if (!mergedState.pluginSettings) {
                mergedState.pluginSettings = {}
            }

            for (const peerState of peerStates) {
                if (!peerState.pluginSettings) continue

                for (const [pluginKey, remoteEntry] of Object.entries(peerState.pluginSettings)) {
                    if (CORE_TABBY_CONFIG_KEYS.has(pluginKey) || pluginKey.startsWith('_') || excludedKeys.has(pluginKey)) {
                        continue
                    }
                    if (!remoteEntry || remoteEntry.data === undefined) continue

                    const localEntry = mergedState.pluginSettings[pluginKey]
                    const currentLocalValue = this.config.store[pluginKey]
                    const hasLocal = currentLocalValue !== undefined && currentLocalValue !== null
                    const localHash = localEntry?.contentHash || (hasLocal ? this.deviceIdentity.hashContent(currentLocalValue) : '')

                    if (localHash === remoteEntry.contentHash) {
                        // Identical content, fast-forward rev
                        if (localEntry) {
                            localEntry.rev = Math.max(localEntry.rev || 1, remoteEntry.rev || 1)
                        }
                    } else if (!hasLocal) {
                        // Local machine does not have settings for this plugin yet, adopt safely
                        console.log(
                            `[tabby-sync-and-backup] Adopting plugin settings for "${pluginKey}" from peer "${peerState.deviceName || peerState.deviceId}" (rev ${remoteEntry.rev})`
                        )
                        this.applyPluginSettingToConfigStore(pluginKey, remoteEntry.data)
                        mergedState.pluginSettings[pluginKey] = { ...remoteEntry }
                        result.pluginSettingsUpdated++
                    } else {
                        // Both have settings for this plugin, compare Lamport revisions & baseHash lineage
                        const localRev = localEntry?.rev || 1
                        const remoteRev = remoteEntry.rev || 1
                        const localBase = localEntry?.baseRev || 0
                        const remoteBase = remoteEntry.baseRev || 0

                        // A fast-forward is only safe if the remote change actually descends from our local hash
                        // (or explicitly recorded our local hash as resolved during conflict resolution).
                        const remoteAlreadyResolvedLocal =
                            !!localHash &&
                            !!remoteEntry.resolvedRemoteHashes?.includes(localHash)
                        const localAlreadyResolvedRemote =
                            !!remoteEntry.contentHash &&
                            !!localEntry?.resolvedRemoteHashes?.includes(remoteEntry.contentHash)

                        // Both devices may have independently resolved the same conflict with "Keep local",
                        // producing either equal symmetric baseHash entries or mutually resolved hashes.
                        // Break that deadlock deterministically by deviceId so both converge without looping.
                        const symmetricKeepLocal =
                            (localAlreadyResolvedRemote && remoteAlreadyResolvedLocal) ||
                            (!!localEntry?.baseHash &&
                                !!remoteEntry.baseHash &&
                                localEntry.baseHash === remoteEntry.contentHash &&
                                remoteEntry.baseHash === localHash)

                        // A fast-forward is safe whenever one side's parent (baseHash) is exactly the other side's
                        // current contentHash — content lineage is stronger than potentially skewed revision counters.
                        const remoteDescendsFromLocal =
                            !!remoteEntry.baseHash &&
                            remoteEntry.baseHash === localHash

                        const localDescendsFromRemote =
                            !!localEntry?.baseHash &&
                            localEntry.baseHash === remoteEntry.contentHash

                        const convergeRev = Math.max(localRev, remoteRev) + 1

                        if (symmetricKeepLocal) {
                            const localWins = localState.deviceId > peerState.deviceId
                            if (!result.pluginSettingsTieBreaks) {
                                result.pluginSettingsTieBreaks = []
                            }
                            if (localWins) {
                                console.log(
                                    `[tabby-sync-and-backup] Plugin settings "${pluginKey}" have symmetric keep-local revisions; local device "${localState.deviceId}" wins tie-break.`
                                )
                                if (localEntry) {
                                    localEntry.rev = Math.max(localEntry.rev || 1, remoteRev)
                                }
                                result.pluginSettingsTieBreaks.push({
                                    pluginKey,
                                    localWon: true,
                                    winnerDeviceName: localState.deviceName || localState.deviceId,
                                })
                            } else {
                                console.log(
                                    `[tabby-sync-and-backup] Plugin settings "${pluginKey}" have symmetric keep-local revisions; adopting peer "${peerState.deviceId}" via tie-break.`
                                )
                                this.applyPluginSettingToConfigStore(pluginKey, remoteEntry.data)
                                mergedState.pluginSettings[pluginKey] = {
                                    ...remoteEntry,
                                    rev: Math.max(localRev, remoteRev),
                                }
                                result.pluginSettingsUpdated++
                                result.pluginSettingsTieBreaks.push({
                                    pluginKey,
                                    localWon: false,
                                    winnerDeviceName: peerState.deviceName || peerState.deviceId,
                                })
                            }
                        } else if (remoteAlreadyResolvedLocal && !localAlreadyResolvedRemote) {
                            // Peer explicitly resolved our exact local contentHash (even if our local rev drifted higher).
                            console.log(
                                `[tabby-sync-and-backup] Peer "${peerState.deviceName || peerState.deviceId}" already resolved local "${pluginKey}" hash; adopting remote (rev ${remoteRev} vs local ${localRev} -> ${convergeRev}).`
                            )
                            this.applyPluginSettingToConfigStore(pluginKey, remoteEntry.data)
                            const mergedResolved = new Set<string>([
                                ...(Array.isArray(localEntry?.resolvedRemoteHashes) ? localEntry.resolvedRemoteHashes : []),
                                ...(Array.isArray(remoteEntry.resolvedRemoteHashes) ? remoteEntry.resolvedRemoteHashes : []),
                                localHash,
                            ])
                            mergedState.pluginSettings[pluginKey] = {
                                ...remoteEntry,
                                rev: convergeRev,
                                baseRev: remoteRev,
                                resolvedRemoteHashes: Array.from(mergedResolved).slice(-20),
                            }
                            result.pluginSettingsUpdated++
                        } else if (localAlreadyResolvedRemote && !remoteAlreadyResolvedLocal) {
                            // We explicitly resolved remote's exact contentHash (even if remote rev drifted higher).
                            console.log(
                                `[tabby-sync-and-backup] Local already resolved peer "${peerState.deviceName || peerState.deviceId}" hash for "${pluginKey}"; keeping local (rev ${localRev} vs remote ${remoteRev} -> ${convergeRev}).`
                            )
                            if (localEntry) {
                                localEntry.rev = convergeRev
                                localEntry.baseRev = Math.max(localEntry.baseRev || 0, remoteRev)
                            }
                        } else if (remoteDescendsFromLocal) {
                            // Fast-forward: remote edited our exact current content
                            console.log(
                                `[tabby-sync-and-backup] Remote plugin settings "${pluginKey}" from "${peerState.deviceName || peerState.deviceId}" descend from local content (rev ${remoteRev} vs local ${localRev} -> ${convergeRev}). Updating local.`
                            )
                            this.applyPluginSettingToConfigStore(pluginKey, remoteEntry.data)
                            mergedState.pluginSettings[pluginKey] = {
                                ...remoteEntry,
                                rev: Math.max(remoteRev, localRev + 1),
                            }
                            result.pluginSettingsUpdated++
                        } else if (localDescendsFromRemote) {
                            // Local edited remote's exact current content, keep local and advance rev so peer fast-forwards
                            if (localEntry) {
                                localEntry.rev = Math.max(localRev, remoteRev + 1)
                                localEntry.baseRev = Math.max(localEntry.baseRev || 0, remoteRev)
                            }
                        } else {
                            // Concurrent conflict or independent first-sync histories: ask user instead of overwriting!
                            console.warn(
                                `[tabby-sync-and-backup] Plugin settings conflict detected for "${pluginKey}" with peer "${peerState.deviceName || peerState.deviceId}". Local rev ${localRev}, Remote rev ${remoteRev}.`
                            )
                            if (!result.pluginSettingsConflicts) {
                                result.pluginSettingsConflicts = []
                            }
                            const conflictInfo: PluginSettingConflictInfo = {
                                pluginKey,
                                localDeviceName: localState.deviceName,
                                remoteDeviceId: peerState.deviceId,
                                remoteDeviceName: peerState.deviceName || peerState.deviceId,
                                localUpdatedAt: localEntry?.updatedAt,
                                remoteUpdatedAt: remoteEntry.updatedAt,
                                remoteEntry,
                            }
                            const existingIdx = result.pluginSettingsConflicts.findIndex(c => c.pluginKey === pluginKey)
                            if (existingIdx >= 0) {
                                result.pluginSettingsConflicts[existingIdx] = conflictInfo
                            } else {
                                result.pluginSettingsConflicts.push(conflictInfo)
                            }
                        }
                    }
                }
            }
        }

        // -------------------------------------------------------------
        // E. APPLY CHANGES TO TABBY CONFIG STORE & SAVE
        // -------------------------------------------------------------
        const hasChanges =
            result.profilesAdded > 0 ||
            result.profilesUpdated > 0 ||
            result.profilesDeleted > 0 ||
            result.conflictsCreated > 0 ||
            result.groupsAdded > 0 ||
            result.groupsUpdated > 0 ||
            result.groupsDeleted > 0 ||
            result.vaultUpdated ||
            result.pluginSettingsUpdated > 0

        if (hasChanges) {
            this.config.store.profiles = localProfiles
            this.config.store.groups = localGroups
            await this.config.save()
        }

        mergedState.updatedAt = new Date().toISOString()
        return { mergedState, result }
    }
}
