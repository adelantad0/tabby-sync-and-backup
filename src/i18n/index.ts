import { en } from './en'
import { ru } from './ru'
import { zhCN } from './zh-cn'

export { en, ru, zhCN }

export type TranslationDict = typeof en

/**
 * Plugin dictionaries keyed by Tabby / ngx-translate language code.
 * Note: `zh` and `ru` are aliases; Tabby core uses BCP 47 codes like `zh-CN` / `ru-RU`.
 */
const PLUGIN_DICTS: Record<string, any> = {
    'en-US': en,
    'en': en,
    'ru-RU': ru,
    'ru': ru,
    'zh-CN': zhCN,
    'zh': zhCN,
}

/**
 * Resolve the best matching plugin dictionary for a Tabby locale code.
 * Falls back to English when Tabby is using a locale we do not translate yet,
 * so plugin UI never shows raw `SYNC_BACKUP.*` keys.
 */
function resolveDict(lang: string): any {
    if (PLUGIN_DICTS[lang]) {
        return PLUGIN_DICTS[lang]
    }
    const base = lang.split('-')[0]
    if (base && PLUGIN_DICTS[base]) {
        return PLUGIN_DICTS[base]
    }
    return en
}

/** Fill in missing leaves only — never overwrite keys coming from Tabby core. */
function mergeMissing(target: any, source: any): void {
    if (!source || typeof source !== 'object') return
    for (const key of Object.keys(source)) {
        const srcVal = source[key]
        if (srcVal && typeof srcVal === 'object' && !Array.isArray(srcVal)) {
            if (!target[key] || typeof target[key] !== 'object') {
                target[key] = {}
            }
            mergeMissing(target[key], srcVal)
        } else if (target[key] === undefined) {
            target[key] = srcVal
        }
    }
}

function getLoadedTranslations(translate: any, lang: string): any {
    try {
        return translate?.translations?.[lang]
    } catch {
        return undefined
    }
}

function applyDict(translate: any, lang: string): boolean {
    const loaded = getLoadedTranslations(translate, lang)
    if (!loaded || typeof loaded !== 'object' || Object.keys(loaded).length === 0) {
        return false
    }
    mergeMissing(loaded, resolveDict(lang))
    return true
}

const hookedServices = new WeakSet<object>()

/**
 * Safely merges plugin dictionaries into Tabby's TranslateService.
 *
 * Calling `translate.setTranslation(lang, dict, true)` at plugin construction time
 * registers `zh-CN` / `ru-RU` in `translate.langs` before Tabby core loads its own
 * bundled `.po` language pack. `LocaleService.setLocale()` skips loading the core
 * pack whenever the language is already listed, leaving Tabby's own UI untranslated.
 *
 * Instead, never call `setTranslation` and never touch `langs`. Only merge missing
 * keys into already-loaded language packs, and subscribe once to re-apply whenever
 * Tabby finishes loading or switching a locale.
 */
export function registerTranslations(translate: any): void {
    if (!translate) return

    // Apply to all language packs Tabby has already loaded
    const langs: string[] = Array.isArray(translate.langs) ? translate.langs : []
    for (const lang of langs) {
        applyDict(translate, lang)
    }

    if (hookedServices.has(translate)) return
    hookedServices.add(translate)

    const handler = (evt: any): void => {
        const lang = evt?.lang
        if (typeof lang === 'string' && lang.length > 0) {
            applyDict(translate, lang)
        }
    }

    for (const evtName of ['onTranslationChange', 'onLangChange', 'onDefaultLangChange']) {
        const emitter = translate[evtName]
        if (emitter && typeof emitter.subscribe === 'function') {
            emitter.subscribe(handler)
        }
    }
}
