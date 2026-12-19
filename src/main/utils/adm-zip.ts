import type AdmZip from 'adm-zip'

type AdmZipCtor = typeof AdmZip

let ctor: AdmZipCtor | null = null

/** Load adm-zip on first use instead of at main-bundle evaluation. */
function loadAdmZip(): AdmZipCtor {
  if (!ctor) {
    const mod = require('adm-zip') as unknown
    const loaded = typeof mod === 'function' ? mod : (mod as { default?: AdmZipCtor } | undefined)?.default
    ctor = loaded as AdmZipCtor
  }
  return ctor
}

/** Lazy `new AdmZip(...)` — mirrors the constructor's arguments. */
export function createAdmZip(...args: ConstructorParameters<AdmZipCtor>): AdmZip {
  const Ctor = loadAdmZip()
  return new Ctor(...args)
}
