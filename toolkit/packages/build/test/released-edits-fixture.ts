// Exact historical corrections, not permission to edit either version again.
// Historical prose stays represented by digest only.
export const RELEASED_EDITS = new Map([
  ['0.171.0', {
    tagSha256: 'f246abf9a527646b8a32a4b64c112bf43588e4b7f5bcf5ae78b5914160b81d5f',
    currentSha256: 'e7e10f7ab897a0c5dcd8d38faad0e76c18506bb4ea7ca7f57288b2936ef815a2',
    reason: 'Historical whitespace cleanup removed exactly seven empty lines from the released block.',
  }],
  ['0.174.0', {
    tagSha256: '877f285e2b1e9a04bbd0707b60f8a0a0064d486d3702c9f209d9ace8c2a2e6e2',
    currentSha256: '966727fae9119a730e98b4da7d2be6d6ba974016bd090af65c2ee3eae3978809',
    reason: 'A deliberate correction removed a private default and documented the empty default.',
  }],
])
