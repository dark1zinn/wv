# Shared by the bash and zsh scripts: plain POSIX sh plus `local` and $'\t'.
# _wv_spec and _wv_values (above) hold the command tree; nothing here runs until a completion is asked for.

# The value ref of flag $2 of command $1 ("." for a switch); nothing when unknown.
_wv_flag_ref() {
  local kind a b rest
  { _wv_spec "$1"; _wv_spec @global; } | while IFS=$'\t' read -r kind a b rest; do
    if [ "$kind" = f ] && [ "$a" = "$2" ]; then
      printf '%s\n' "$b"
      break
    fi
  done
}

_wv_has_sub() {
  local kind a rest
  _wv_spec "$1" | while IFS=$'\t' read -r kind a rest; do
    if [ "$kind" = s ] && [ "$a" = "$2" ]; then
      echo y
      break
    fi
  done
}

# The value ref of positional number $2 of command $1.
_wv_positional_ref() {
  local kind a rest i=0
  _wv_spec "$1" | while IFS=$'\t' read -r kind a rest; do
    [ "$kind" = p ] || continue
    i=$((i + 1))
    if [ "$i" -eq "$2" ]; then
      printf '%s\n' "$a"
      break
    fi
  done
}

# The values of ref $1, each prefixed with $2; $3 is the first positional (the key of `wv config set`).
# Playlist names come from a running daemon; `wv completions --playlists` never starts one.
_wv_emit() {
  local line
  case $1 in
    '' | . | -) ;;
    @files) echo @files ;;
    @playlists)
      wv completions --playlists 2>/dev/null | while IFS= read -r line; do
        printf '%s%s\n' "$2" "$line"
      done
      ;;
    @config-value) _wv_emit "cfg:$3" "$2" ;;
    *)
      _wv_values "$1" | while IFS= read -r line; do
        printf '%s%s\n' "$2" "$line"
      done
      ;;
  esac
}

# Candidates for the last argument, given every word after `wv`: "value<TAB>description" per line,
# or "@files" for file names.
_wv_candidates() {
  local cmdpath=wv expect='' arg1='' npos=0 w ref kind a b rest
  while [ $# -gt 1 ]; do
    w=$1
    shift
    if [ -n "$expect" ]; then
      expect=''
      continue
    fi
    case $w in
      -*=*) ;;
      -*)
        ref=$(_wv_flag_ref "$cmdpath" "$w")
        [ "$ref" = . ] || expect=$ref
        ;;
      *)
        if [ "$npos" -eq 0 ] && [ -n "$(_wv_has_sub "$cmdpath" "$w")" ]; then
          cmdpath="$cmdpath $w"
        else
          npos=$((npos + 1))
          [ "$npos" -eq 1 ] && arg1=$w
        fi
        ;;
    esac
  done
  if [ -n "$expect" ]; then
    _wv_emit "$expect" '' "$arg1"
    return
  fi
  case $1 in
    -*=*)
      _wv_emit "$(_wv_flag_ref "$cmdpath" "${1%%=*}")" "${1%%=*}=" "$arg1"
      return
      ;;
    -*)
      { _wv_spec "$cmdpath"; _wv_spec @global; } | while IFS=$'\t' read -r kind a b rest; do
        [ "$kind" = f ] && printf '%s\t%s\n' "$a" "$rest"
      done
      return
      ;;
  esac
  if [ "$npos" -eq 0 ]; then
    _wv_spec "$cmdpath" | while IFS=$'\t' read -r kind a b; do
      [ "$kind" = s ] && printf '%s\t%s\n' "$a" "$b"
    done
  fi
  _wv_emit "$(_wv_positional_ref "$cmdpath" $((npos + 1)))" '' "$arg1"
}
