import { Injectable } from '@angular/core'
import { ConfigService, NotificationsService, PlatformService, TranslateService } from 'tabby-core'
import { SyncService } from './sync.service'
import { DeviceIdentityService } from './device-identity.service'
import { SyncMergerService } from './sync-merger.service'
import { BackupService } from './backup.service'
import { registerTranslations } from '../i18n'
import {
    SyncDeviceState,
    SyncMergeResult,
    SyncPasswordRequiredError,
    SyncPasswordMismatchError,
} from '../models/sync.model'

export type SyncEngineStatus = 'idle' | 'syncing' | 'success' | 'error' | 'password_required' | 'password_mismatch'

@Injectable({ providedIn: 'root' })
export class SyncEngineService {
    isSyncing = false
    lastSyncStatus: SyncEngineStatus = 'idle'
    lastSyncError?: string
    lastSyncResult?: SyncMergeResult
    lastSyncTime?: Date
    passwordErrorDevice?: string
    passwordErrorEpoch?: number

    private lastFocusSyncTimestamp = 0
    private periodicIntervalId: any = null
    private isInitialized = false
    private configChangeTimer: any = null
    private lastSyncedConfigHash = ''
    private lastPublishedState: SyncDeviceState | null = null

    constructor(
        private config: ConfigService,
        private notifications: NotificationsService,
        private syncService: SyncService,
        private deviceIdentity: DeviceIdentityService,
        private syncMerger: SyncMergerService,
        private backupService: BackupService,
        private translate: TranslateService,
        private platform: PlatformService,
    ) {
        registerTranslations(this.translate)
    }

    /**
     * Initialize automatic sync triggers (Startup, Window Focus, Periodic interval)
     */
    init(): void {
        if (this.isInitialized) return
        this.isInitialized = true

        console.log('[tabby-sync-and-backup] SyncEngineService initializing...')

        // Disaster Recovery Check: If profiles are completely empty (e.g. after Erase config), notify about available backups
        setTimeout(async () => {
            try {
                const profiles = (this.config.store?.profiles || []).filter((p: any) => !p.isBuiltin)
                if (profiles.length === 0) {
                    const snapshots = await this.backupService.listLocalBackups()
                    if (snapshots.length > 0) {
                        this.notifications.notice(this.translate.instant('SYNC_BACKUP.NOTIFICATIONS.DISASTER_RECOVERY_AVAILABLE', { count: snapshots.length }))
                    }
                }
            } catch (e) {
                // Ignore background check error
            }
        }, 2500)

        // 1. Startup sync trigger (delayed by 4 seconds to allow Tabby UI to settle)
        setTimeout(() => {
            const cfg = this.config.store?.syncAndBackup
            if (cfg?.syncEnabled && cfg?.syncOnStartup) {
                console.log('[tabby-sync-and-backup] Triggering startup sync...')
                this.syncNow(false).catch(err => {
                    console.warn('[tabby-sync-and-backup] Startup sync encountered an issue:', err)
                })
            }
        }, 4000)

        // 2. Window focus listener (debounced by 30 seconds)
        if (typeof window !== 'undefined') {
            window.addEventListener('focus', () => {
                const now = Date.now()
                const cfg = this.config.store?.syncAndBackup
                if (cfg?.syncEnabled && cfg?.syncOnFocus) {
                    if (now - this.lastFocusSyncTimestamp > 30000) {
                        this.lastFocusSyncTimestamp = now
                        console.log('[tabby-sync-and-backup] Window gained focus, triggering sync...')
                        this.syncNow(false).catch(err => {
                            console.warn('[tabby-sync-and-backup] Window focus sync encountered an issue:', err)
                        })
                    }
                }
            })
        }

        // 3. Periodic timer
        this.restartPeriodicTimer()

        // 4. Initialize baseline hash of synchronized entities
        try {
            const initialLocalState = this.syncMerger.buildLocalDeviceState()
            this.lastSyncedConfigHash = this.deviceIdentity.hashContent({
                profiles: initialLocalState.profiles,
                groups: initialLocalState.profileGroups,
                vault: initialLocalState.vault,
                pluginSettings: initialLocalState.pluginSettings,
                colorSchemes: initialLocalState.themes,
            })
        } catch {
            // Ignore initial hash error
        }

        // 5. Config change trigger (debounced by 3.5 seconds)
        if (this.config.changed$) {
            this.config.changed$.subscribe(() => {
                const cfg = this.config.store?.syncAndBackup
                if (!cfg?.syncEnabled || !cfg?.syncOnConfigChange || this.isSyncing) {
                    return
                }

                if (this.configChangeTimer) {
                    clearTimeout(this.configChangeTimer)
                }

                this.configChangeTimer = setTimeout(() => {
                    const currentCfg = this.config.store?.syncAndBackup
                    if (!currentCfg?.syncEnabled || !currentCfg?.syncOnConfigChange || this.isSyncing) {
                        return
                    }

                    try {
                        const localState = this.syncMerger.buildLocalDeviceState()
                        const contentToHash = {
                            profiles: localState.profiles,
                            groups: localState.profileGroups,
                            vault: localState.vault,
                            pluginSettings: localState.pluginSettings,
                            colorSchemes: localState.themes,
                        }
                        const currentHash = this.deviceIdentity.hashContent(contentToHash)
                        if (currentHash === this.lastSyncedConfigHash) {
                            return
                        }
                        console.log('[tabby-sync-and-backup] Config change detected on synced entities, triggering auto-sync...')
                        this.syncNow(false).catch(err => {
                            console.warn('[tabby-sync-and-backup] Config change sync encountered an issue:', err)
                        })
                    } catch (e) {
                        console.warn('[tabby-sync-and-backup] Error evaluating config change:', e)
                    }
                }, 3500)
            })
        }
    }

    /**
     * Restart or update periodic timer based on config
     */
    restartPeriodicTimer(): void {
        if (this.periodicIntervalId) {
            clearInterval(this.periodicIntervalId)
            this.periodicIntervalId = null
        }

        const cfg = this.config.store?.syncAndBackup
        if (cfg?.syncEnabled && cfg?.periodicSync) {
            const minutes = Math.max(1, cfg.syncIntervalMinutes || 15)
            const ms = minutes * 60 * 1000
            console.log(`[tabby-sync-and-backup] Setting periodic sync every ${minutes} min`)
            this.periodicIntervalId = setInterval(() => {
                if (this.config.store?.syncAndBackup?.syncEnabled) {
                    this.syncNow(false).catch(err => {
                        console.warn('[tabby-sync-and-backup] Periodic sync error:', err)
                    })
                }
            }, ms)
        }
    }

    /**
     * Execute full multi-device synchronization cycle
     */
    async syncNow(manual: boolean = false): Promise<SyncMergeResult> {
        if (this.isSyncing) {
            console.log('[tabby-sync-and-backup] Sync already in progress, skipping.')
            return (
                this.lastSyncResult || {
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
            )
        }

        const target = this.syncService.getActiveTargetConfig()
        if (target.provider === 'local' && !target.localSyncPath) {
            const msg = 'Local sync path is not configured. Please set a destination folder in Settings.'
            if (manual) this.notifications.error(msg)
            throw new Error(msg)
        }
        if (target.provider === 'webdav' && !target.webdavUrl) {
            const msg = 'WebDAV URL is not configured. Please enter your server URL in Settings.'
            if (manual) this.notifications.error(msg)
            throw new Error(msg)
        }

        this.isSyncing = true
        this.lastSyncStatus = 'syncing'
        this.lastSyncError = undefined
        this.passwordErrorDevice = undefined
        this.passwordErrorEpoch = undefined

        try {
            console.log('[tabby-sync-and-backup] Starting sync cycle...')

            // STEP 1: Always create a safety Pre-Sync backup snapshot before touching any config!
            try {
                await this.backupService.createLocalBackup('Pre-Sync')
                console.log('[tabby-sync-and-backup] Safety Pre-Sync backup created successfully.')
            } catch (backupErr) {
                console.warn('[tabby-sync-and-backup] Could not create Pre-Sync backup:', backupErr)
            }

            // STEP 2: Fetch device states from cluster storage.
            // Only request our own published snapshot when the in-memory baseline is absent (e.g. after restart).
            const localDeviceId = this.deviceIdentity.getDeviceId()
            const needsOwnBaseline = !this.lastPublishedState
            const clusterStates = await this.syncService.fetchClusterDeviceStates(target, needsOwnBaseline)
            const ownPublishedState = needsOwnBaseline
                ? (clusterStates.find(s => s.deviceId === localDeviceId) || null)
                : null
            const peerStates = clusterStates.filter(s => s.deviceId !== localDeviceId)
            console.log(`[tabby-sync-and-backup] Fetched ${peerStates.length} peer device states from cluster.`)

            // STEP 3: Build local device state and merge
            const cachedPreviousState = this.lastPublishedState || ownPublishedState
            const localState = this.syncMerger.buildLocalDeviceState(cachedPreviousState)

            const { mergedState, result } = await this.syncMerger.mergeClusterStates(localState, peerStates)

            // Notify user when a symmetric keep-local conflict was resolved by deterministic tie-break
            if (result.pluginSettingsTieBreaks && result.pluginSettingsTieBreaks.length > 0) {
                for (const tb of result.pluginSettingsTieBreaks) {
                    if (tb.localWon) {
                        this.notifications.notice(
                            this.translate.instant('SYNC_BACKUP.NOTIFICATIONS.PLUGIN_TIE_BREAK_WINNER', {
                                plugin: tb.pluginKey,
                                device: tb.winnerDeviceName,
                            })
                        )
                    } else {
                        this.notifications.notice(
                            this.translate.instant('SYNC_BACKUP.NOTIFICATIONS.PLUGIN_TIE_BREAK_ADOPTED', {
                                plugin: tb.pluginKey,
                                device: tb.winnerDeviceName,
                            })
                        )
                    }
                }
            }

            // Interactive Vault Conflict Resolution
            if (result.vaultConflict) {
                const conflict = result.vaultConflict
                console.warn('[tabby-sync-and-backup] Vault conflict detected:', conflict)

                if (manual) {
                    const res = await this.platform.showMessageBox({
                        type: 'warning',
                        message: this.translate.instant('SYNC_BACKUP.CONFLICT.VAULT_TITLE'),
                        detail: this.translate.instant('SYNC_BACKUP.CONFLICT.VAULT_DETAIL', {
                            localDevice: conflict.localDeviceName,
                            remoteDevice: conflict.remoteDeviceName,
                        }),
                        buttons: [
                            this.translate.instant('SYNC_BACKUP.CONFLICT.VAULT_KEEP_LOCAL', { device: conflict.localDeviceName }),
                            this.translate.instant('SYNC_BACKUP.CONFLICT.VAULT_ADOPT_REMOTE', { device: conflict.remoteDeviceName }),
                            this.translate.instant('SYNC_BACKUP.CONFLICT.VAULT_ABORT_AND_DISABLE'),
                        ],
                        defaultId: 0,
                        cancelId: 2,
                    })

                    if (res.response === 0) {
                        // 1. Keep local Vault, advance revision so it becomes authoritative over remote
                        console.log('[tabby-sync-and-backup] User chose to KEEP LOCAL vault.')
                        const localRev = mergedState.vault?.rev || 1
                        const remoteRev = conflict.remoteVault.rev || 1
                        const newRev = Math.max(localRev, remoteRev) + 1
                        if (mergedState.vault) {
                            mergedState.vault.rev = newRev
                            mergedState.vault.baseRev = localRev
                            mergedState.vault.updatedAt = new Date().toISOString()
                        }
                        this.notifications.notice(this.translate.instant('SYNC_BACKUP.NOTIFICATIONS.VAULT_KEPT_LOCAL'))
                    } else if (res.response === 1) {
                        // 2. Adopt remote Vault from peer
                        console.log(`[tabby-sync-and-backup] User chose to ADOPT REMOTE vault from "${conflict.remoteDeviceName}".`)
                        const remoteData = conflict.remoteVault.data
                        this.config.store.vault = {
                            version: remoteData.version || 1,
                            contents: remoteData.contents,
                            keySalt: remoteData.keySalt,
                            iv: remoteData.iv,
                        }
                        try {
                            (this.config as any).vault?.setStore(this.config.store.vault)
                        } catch (e) {
                            console.warn('[tabby-sync-and-backup] Could not update runtime vault store:', e)
                        }
                        const localRev = mergedState.vault?.rev || 1
                        const remoteRev = conflict.remoteVault.rev || 1
                        const newRev = Math.max(localRev, remoteRev) + 1
                        mergedState.vault = {
                            ...conflict.remoteVault,
                            rev: newRev,
                            baseRev: remoteRev,
                            updatedAt: new Date().toISOString(),
                        }
                        await this.config.save()
                        result.vaultUpdated = true
                        this.notifications.notice(
                            this.translate.instant('SYNC_BACKUP.NOTIFICATIONS.VAULT_ADOPTED_REMOTE', {
                                device: conflict.remoteDeviceName,
                            })
                        )
                    } else {
                        // 3. User clicked Cancel: Abort & Disable Vault sync (User safe-abort requirement)
                        console.log('[tabby-sync-and-backup] User chose to ABORT and DISABLE Vault sync.')
                        this.config.store.syncAndBackup.syncVault = false
                        delete mergedState.vault
                        await this.config.save()
                        this.notifications.notice(
                            this.translate.instant('SYNC_BACKUP.NOTIFICATIONS.VAULT_SYNC_DISABLED_NOTICE')
                        )
                    }
                } else {
                    // Background sync: inform user via notification without interrupting terminal typing
                    this.notifications.notice(
                        this.translate.instant('SYNC_BACKUP.NOTIFICATIONS.VAULT_CONFLICT_BACKGROUND', {
                            device: conflict.remoteDeviceName,
                        })
                    )
                }
            }

            // Interactive Third-Party Plugin Settings Conflict Resolution
            if (result.pluginSettingsConflicts && result.pluginSettingsConflicts.length > 0) {
                console.warn('[tabby-sync-and-backup] Plugin settings conflicts detected:', result.pluginSettingsConflicts)

                if (manual) {
                    for (const conflict of result.pluginSettingsConflicts) {
                        const res = await this.platform.showMessageBox({
                            type: 'warning',
                            message: this.translate.instant('SYNC_BACKUP.CONFLICT.PLUGIN_TITLE', {
                                plugin: conflict.pluginKey,
                            }),
                            detail: this.translate.instant('SYNC_BACKUP.CONFLICT.PLUGIN_DETAIL', {
                                plugin: conflict.pluginKey,
                                localDevice: conflict.localDeviceName,
                                remoteDevice: conflict.remoteDeviceName,
                            }),
                            buttons: [
                                this.translate.instant('SYNC_BACKUP.CONFLICT.PLUGIN_KEEP_LOCAL', { device: conflict.localDeviceName }),
                                this.translate.instant('SYNC_BACKUP.CONFLICT.PLUGIN_ADOPT_REMOTE', { device: conflict.remoteDeviceName }),
                                this.translate.instant('SYNC_BACKUP.CONFLICT.PLUGIN_SKIP'),
                            ],
                            defaultId: 0,
                            cancelId: 2,
                        })

                        if (res.response === 0) {
                            console.log(`[tabby-sync-and-backup] User chose to KEEP LOCAL settings for plugin "${conflict.pluginKey}".`)
                            if (!mergedState.pluginSettings) mergedState.pluginSettings = {}
                            const localEntry = mergedState.pluginSettings[conflict.pluginKey]
                            const localRev = localEntry?.rev || 1
                            const remoteRev = conflict.remoteEntry.rev || 1
                            const newRev = Math.max(localRev, remoteRev) + 1
                            if (localEntry) {
                                localEntry.rev = newRev
                                localEntry.baseRev = remoteRev
                                localEntry.baseHash = conflict.remoteEntry.contentHash
                                const prevResolved = Array.isArray(localEntry.resolvedRemoteHashes) ? localEntry.resolvedRemoteHashes : []
                                if (conflict.remoteEntry.contentHash) {
                                    localEntry.resolvedRemoteHashes = Array.from(
                                        new Set([...prevResolved, conflict.remoteEntry.contentHash])
                                    ).slice(-20)
                                }
                                localEntry.updatedAt = new Date().toISOString()
                            }
                            this.notifications.notice(
                                this.translate.instant('SYNC_BACKUP.NOTIFICATIONS.PLUGIN_KEPT_LOCAL', {
                                    plugin: conflict.pluginKey,
                                })
                            )
                        } else if (res.response === 1) {
                            console.log(
                                `[tabby-sync-and-backup] User chose to ADOPT REMOTE settings for plugin "${conflict.pluginKey}" from "${conflict.remoteDeviceName}".`
                            )
                            this.syncMerger.applyPluginSettingToConfigStore(conflict.pluginKey, conflict.remoteEntry.data)
                            if (!mergedState.pluginSettings) mergedState.pluginSettings = {}
                            const prevLocalEntry = mergedState.pluginSettings[conflict.pluginKey]
                            const localRev = prevLocalEntry?.rev || 1
                            const remoteRev = conflict.remoteEntry.rev || 1
                            const newRev = Math.max(localRev, remoteRev) + 1
                            const mergedResolved = new Set<string>([
                                ...(Array.isArray(prevLocalEntry?.resolvedRemoteHashes) ? prevLocalEntry.resolvedRemoteHashes : []),
                                ...(Array.isArray(conflict.remoteEntry.resolvedRemoteHashes) ? conflict.remoteEntry.resolvedRemoteHashes : []),
                            ])
                            if (prevLocalEntry?.contentHash) {
                                mergedResolved.add(prevLocalEntry.contentHash)
                            }
                            mergedState.pluginSettings[conflict.pluginKey] = {
                                ...conflict.remoteEntry,
                                rev: newRev,
                                baseRev: remoteRev,
                                resolvedRemoteHashes: Array.from(mergedResolved).slice(-20),
                                updatedAt: new Date().toISOString(),
                            }
                            await this.config.save()
                            result.pluginSettingsUpdated++
                            this.notifications.notice(
                                this.translate.instant('SYNC_BACKUP.NOTIFICATIONS.PLUGIN_ADOPTED_REMOTE', {
                                    plugin: conflict.pluginKey,
                                    device: conflict.remoteDeviceName,
                                })
                            )
                        } else {
                            console.log(`[tabby-sync-and-backup] User skipped conflict resolution for plugin "${conflict.pluginKey}".`)
                            this.notifications.notice(
                                this.translate.instant('SYNC_BACKUP.NOTIFICATIONS.PLUGIN_SKIPPED_NOTICE', {
                                    plugin: conflict.pluginKey,
                                })
                            )
                        }
                    }
                } else {
                    const pluginNames = result.pluginSettingsConflicts.map(c => c.pluginKey).join(', ')
                    this.notifications.notice(
                        this.translate.instant('SYNC_BACKUP.NOTIFICATIONS.PLUGIN_CONFLICT_BACKGROUND', {
                            plugins: pluginNames,
                        })
                    )
                }
            }

            // STEP 4: Publish updated state to devices/<deviceId>.json
            await this.syncService.publishDeviceState(target, mergedState)

            // Cache published state in memory without polluting Tabby's ConfigProxy
            this.lastPublishedState = JSON.parse(JSON.stringify(mergedState))
            if (!this.config.store.syncAndBackup) {
                this.config.store.syncAndBackup = {}
            }
            this.config.store.syncAndBackup.lastSyncedAt = Date.now()
            await this.config.save()

            // Update baseline hash of synced entities to prevent circular sync trigger
            try {
                this.lastSyncedConfigHash = this.deviceIdentity.hashContent({
                    profiles: mergedState.profiles,
                    groups: mergedState.profileGroups,
                    vault: mergedState.vault,
                    pluginSettings: mergedState.pluginSettings,
                    colorSchemes: mergedState.themes,
                })
            } catch {
                // Ignore hash update error
            }

            // Update internal service status
            this.lastSyncStatus = 'success'
            this.lastSyncTime = new Date()
            this.lastSyncResult = result
            this.lastSyncError = undefined
            this.passwordErrorDevice = undefined
            this.passwordErrorEpoch = undefined

            // STEP 5: Notify user
            const changesCount =
                result.profilesAdded +
                result.profilesUpdated +
                result.profilesDeleted +
                result.conflictsCreated +
                result.groupsAdded +
                result.groupsUpdated +
                result.groupsDeleted +
                (result.vaultUpdated ? 1 : 0) +
                result.pluginSettingsUpdated

            if (changesCount > 0) {
                const parts: string[] = []
                if (result.profilesAdded > 0) parts.push(`+${result.profilesAdded} added`)
                if (result.profilesUpdated > 0) parts.push(`~${result.profilesUpdated} updated`)
                if (result.profilesDeleted > 0) parts.push(`-${result.profilesDeleted} deleted`)
                if (result.conflictsCreated > 0) parts.push(`!${result.conflictsCreated} conflicts`)
                if (result.vaultUpdated) parts.push(`~vault updated`)
                if (result.pluginSettingsUpdated > 0) parts.push(`~${result.pluginSettingsUpdated} plugins`)
                const summary = parts.join(', ')

                this.notifications.notice(this.translate.instant('SYNC_BACKUP.NOTIFICATIONS.SYNC_COMPLETED', { summary }))
                if (result.pluginSettingsUpdated > 0) {
                    this.notifications.notice(this.translate.instant('SYNC_BACKUP.NOTIFICATIONS.PLUGIN_RESTART_HINT'))
                }
            } else if (manual) {
                this.notifications.notice(this.translate.instant('SYNC_BACKUP.NOTIFICATIONS.SYNC_UP_TO_DATE'))
            }

            return result
        } catch (err: any) {
            console.error('[tabby-sync-and-backup] Sync cycle failed:', err)
            if (err instanceof SyncPasswordRequiredError) {
                this.lastSyncStatus = 'password_required'
                this.passwordErrorDevice = err.peerDeviceName
                this.passwordErrorEpoch = err.remoteEpoch
                this.lastSyncError = `Master password required: sync payload from "${err.peerDeviceName}" is encrypted (Key Epoch #${err.remoteEpoch}).`
                this.notifications.error(this.lastSyncError)
            } else if (err instanceof SyncPasswordMismatchError) {
                this.lastSyncStatus = 'password_mismatch'
                this.passwordErrorDevice = err.peerDeviceName
                this.passwordErrorEpoch = err.remoteEpoch
                this.lastSyncError = `Master password mismatch on "${err.peerDeviceName}" (Remote Epoch #${err.remoteEpoch}, Local Epoch #${err.localEpoch}).`
                this.notifications.error(this.lastSyncError)
            } else {
                this.lastSyncStatus = 'error'
                this.lastSyncError = err?.message || String(err)
                if (manual) {
                    this.notifications.error(this.translate.instant('SYNC_BACKUP.NOTIFICATIONS.SYNC_FAILED', { err: this.lastSyncError }))
                }
            }
            throw err
        } finally {
            this.isSyncing = false
        }
    }
}
