export type HashSet = {
  md5?: string
  sha1?: string
  sha256?: string
  gcid?: string
  prefixMd5?: string
  prefixSha1?: string
  part4mMd5?: string[]
  part10mMd5?: string[]
}

export type HashType = keyof HashSet
