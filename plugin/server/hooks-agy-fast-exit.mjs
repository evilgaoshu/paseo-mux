/**
 * Build the pure POSIX `sh` fast-exit pre-filter for Antigravity (`agy`) hooks.
 * Runs before `command -v python3` and before spawning Python, capturing stdin verbatim
 * so uncertain/main-thread payloads are handed to `python3` byte-for-byte.
 * @returns {string}
 */
export function buildAgyShFastExitBlock() {
  return `PAYLOAD=$(cat 2>/dev/null || true; printf .)
PAYLOAD=\${PAYLOAD%.}

agy_trim_ws() {
  _T=$1
  _N=0
  while :; do
    case "$_T" in
      " "*|"$TAB"*|"$CR"*|"$LF"*)
        _T=\${_T#?}
        _N=$((_N + 1))
        [ "$_N" -le 64 ] || return 1
        ;;
      *) break ;;
    esac
  done
  _N=0
  while :; do
    case "$_T" in
      *" "|*"$TAB"|*"$CR"|*"$LF")
        _T=\${_T%?}
        _N=$((_N + 1))
        [ "$_N" -le 64 ] || return 1
        ;;
      *) break ;;
    esac
  done
  return 0
}

agy_should_fast_exit() {
  # Fail-closed POSIX sh pre-filter for agy: fast-exit ONLY when provably a subagent
  # (non-empty rootConversationId != conversationId or absent/empty conversationId) or
  # PreInvocation with strictly positive canonical integer invocationNum > 0.
  # Any backslash, nested brace, duplicate/ambiguous key, padded value, or non-canonical
  # value falls through to python3 (return 1).
  _P=$1
  case "$_P" in
    *\\\\*) return 1 ;;
  esac
  TAB='\t'
  CR='\r'
  LF='\n'
  agy_trim_ws "$_P" || return 1
  _BODY=$_T
  case "$_BODY" in
    \\{*\\}) ;;
    *) return 1 ;;
  esac
  _BODY=\${_BODY#\\{}
  _BODY=\${_BODY%\\}}
  case "$_BODY" in
    *\\{*|*\\}*) return 1 ;;
  esac

  _OLD_IFS=$IFS
  set -f
  IFS='"'
  _S="X\${_BODY}X"
  set -- $_S
  IFS=$_OLD_IFS
  set +f

  [ "$#" -ge 3 ] && [ "$#" -le 513 ] && [ $(( $# % 2 )) -eq 1 ] || return 1

  _PREV=\${1#X}
  _FIRST=1
  shift

  _SEEN_ROOT=0
  _SEEN_CONV=0
  _SEEN_INV=0
  _SEEN_EVT=0
  _ROOT=""
  _CONV=""
  _EVT=""
  _INV_POS=0

  while [ "$#" -ge 2 ]; do
    _STR=$1
    if [ "$#" -eq 2 ]; then
      _NEXT=\${2%X}
      _LAST=1
    else
      _NEXT=$2
      _LAST=0
    fi

    case "$_STR" in
      rootConversationId|root_conversation_id|conversationId|conversation_id|hookEventName|hook_event_name)
        case "$_STR" in
          rootConversationId|root_conversation_id)
            [ "$_SEEN_ROOT" = "0" ] || return 1
            _SEEN_ROOT=1
            _KIND="root"
            ;;
          conversationId|conversation_id)
            [ "$_SEEN_CONV" = "0" ] || return 1
            _SEEN_CONV=1
            _KIND="conv"
            ;;
          hookEventName|hook_event_name)
            [ "$_SEEN_EVT" = "0" ] || return 1
            _SEEN_EVT=1
            _KIND="evt"
            ;;
        esac
        agy_trim_ws "$_PREV" || return 1
        if [ "$_FIRST" = "1" ]; then
          [ -z "$_T" ] || return 1
        else
          case "$_T" in
            *,) ;;
            *) return 1 ;;
          esac
        fi
        agy_trim_ws "$_NEXT" || return 1
        [ "$_T" = ":" ] || return 1
        [ "$#" -ge 4 ] || return 1
        _VAL=$3
        case "$_VAL" in
          rootConversationId|root_conversation_id|conversationId|conversation_id|invocationNum|invocation_num|hookEventName|hook_event_name)
            return 1
            ;;
          " "*|"$TAB"*|"$CR"*|"$LF"*|[[:space:]]*|*" "|*"$TAB"|*"$CR"|*"$LF"|*[[:space:]])
            return 1
            ;;
        esac
        if [ "$#" -eq 4 ]; then
          _AFTER=\${4%X}
          agy_trim_ws "$_AFTER" || return 1
          [ -z "$_T" ] || return 1
        else
          _AFTER=$4
          agy_trim_ws "$_AFTER" || return 1
          [ "$_T" = "," ] || return 1
        fi
        case "$_KIND" in
          root) _ROOT=$_VAL ;;
          conv) _CONV=$_VAL ;;
          evt) _EVT=$_VAL ;;
        esac
        _PREV=$_AFTER
        _FIRST=0
        shift 4
        continue
        ;;
      invocationNum|invocation_num)
        [ "$_SEEN_INV" = "0" ] || return 1
        _SEEN_INV=1
        agy_trim_ws "$_PREV" || return 1
        if [ "$_FIRST" = "1" ]; then
          [ -z "$_T" ] || return 1
        else
          case "$_T" in
            *,) ;;
            *) return 1 ;;
          esac
        fi
        agy_trim_ws "$_NEXT" || return 1
        case "$_T" in
          :*) _V=\${_T#:} ;;
          *) return 1 ;;
        esac
        if [ "$_LAST" = "1" ]; then
          case "$_V" in
            *,*) return 1 ;;
          esac
          agy_trim_ws "$_V" || return 1
          _INV_RAW=$_T
        else
          case "$_V" in
            *,*) ;;
            *) return 1 ;;
          esac
          _INV_RAW=\${_V%%,*}
          _AFTER_COMMA=\${_V#*,}
          agy_trim_ws "$_AFTER_COMMA" || return 1
          [ -z "$_T" ] || return 1
          agy_trim_ws "$_INV_RAW" || return 1
          _INV_RAW=$_T
        fi
        if [ "$_INV_RAW" = "0" ]; then
          _INV_POS=0
        else
          case "$_INV_RAW" in
            [1-9]*)
              case "$_INV_RAW" in
                *[!0-9]*) return 1 ;;
                *) _INV_POS=1 ;;
              esac
              ;;
            *) return 1 ;;
          esac
        fi
        ;;
    esac
    _PREV=$_NEXT
    _FIRST=0
    shift 2
  done

  if [ -n "$_ROOT" ] && { [ -z "$_CONV" ] || [ "$_ROOT" != "$_CONV" ]; }; then
    return 0
  fi
  if [ "$_INV_POS" = "1" ] && { [ "$_SEEN_EVT" = "0" ] || [ "$_EVT" = "PreInvocation" ]; }; then
    return 0
  fi
  return 1
}

if agy_should_fast_exit "$PAYLOAD"; then
  noop
fi`;
}
