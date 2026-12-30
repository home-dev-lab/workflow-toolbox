#!/bin/sh
# Starts a hook only when its tool call can concern it. Starting node costs far more CPU than this search.
# A hook registration of plugin.json sources this file, with the hook's command as positional parameters and:
#   wt_words  the words separated by `|`, any one of which starts the hook (in lower case when wt_fold is set)
#   wt_fold   `1` when upper and lower case are the same
# The words are looked for in the raw payload, then in the payload without quotes, backslashes and line continuations:
# a word spelled "pu"sh, or cut by a line continuation, still starts the hook. Whatever this file cannot decide starts
# the hook. It is one function called on the last line, so a cut or damaged copy defines nothing and reads nothing.

wt_holds() {
  for wt_word in $wt_words; do
    case $1 in *"$wt_word"*) return 0 ;; esac
  done
  return 1
}

wt_start() {
  printf '%s' "$wt_payload" 2>/dev/null | "$@"
  exit "$?"
}

wt_word_gate() {
  [ "$#" -gt 0 ] && [ -n "${wt_words-}" ] || return 0
  wt_payload=$(cat 2>/dev/null && echo x) || return 0
  wt_payload=${wt_payload%x}
  [ -n "$wt_payload" ] || wt_start "$@"
  case ${wt_fold-}$wt_words in 1*[[:upper:]]*) wt_start "$@" ;; esac
  set -f
  IFS='|'
  if wt_holds "$wt_payload"; then wt_start "$@"; fi
  # Nothing to remove and no case to fold: the raw text was the answer.
  case ${wt_fold-}$wt_payload in 1* | *[\\\']*) ;; *) exit 0 ;; esac
  wt_lower=
  [ -z "${wt_fold-}" ] || wt_lower='y/ABCDEFGHIJKLMNOPQRSTUVWXYZ/abcdefghijklmnopqrstuvwxyz/'
  wt_plain=$(printf '%s\n' "$wt_payload" | LC_ALL=C sed -e 's/\\\\\\n//g' -e "s/[\\\\\"']//g" -e "$wt_lower") || wt_start "$@"
  if [ -z "$wt_plain" ] || wt_holds "$wt_plain"; then wt_start "$@"; fi
  exit 0
}

wt_word_gate "$@"
