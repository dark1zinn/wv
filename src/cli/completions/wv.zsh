_wv() {
  local cur=${words[CURRENT]} pre='' line value desc
  local -a cands
  if [[ $cur == -*=* ]]; then
    pre=${cur%%=*}=
    compset -P "${(b)pre}"
  fi
  for line in "${(@f)$(_wv_candidates "${(@Q)words[2,CURRENT-1]}" "${(Q)cur}")}"; do
    [[ -n $line ]] || continue
    value=${line%%$'\t'*}
    desc=''
    [[ $line == *$'\t'* ]] && desc=${line#*$'\t'}
    if [[ $value == @files ]]; then
      _files
      continue
    fi
    value=${value#$pre}
    cands+=("${value//:/\\:}${desc:+:$desc}")
  done
  (($#cands)) && _describe -t values wv cands
}

# From $fpath zsh runs this file as the body of _wv; sourced, it registers _wv.
if [[ ${funcstack[1]} == _wv ]]; then
  _wv "$@"
else
  compdef _wv wv
fi
