_wv() {
  local i t prev='' raw=${COMP_WORDS[COMP_CWORD]} line c
  local -a w=()
  # bash splits "--source=local" and "mirror:spotify" at = and :; glue them back.
  for ((i = 1; i <= COMP_CWORD; i++)); do
    t=${COMP_WORDS[i]}
    if ((${#w[@]})) && [[ $t == [=:] || $prev == [=:] ]]; then
      w[-1]+=$t
    else
      w+=("$t")
    fi
    prev=$t
  done
  local cur=${w[-1]}
  # What bash replaces is only the part after the last = or :.
  local strip=$((${#cur} - ${#raw}))
  COMPREPLY=()
  while IFS= read -r line; do
    c=${line%%$'\t'*}
    if [[ $c == @files ]]; then
      compopt -o filenames 2>/dev/null
      while IFS= read -r c; do COMPREPLY+=("$c"); done < <(compgen -f -- "$raw")
      continue
    fi
    [[ $c == "$cur"* ]] || continue
    printf -v c '%q' "${c:strip}"
    COMPREPLY+=("$c")
  done < <(_wv_candidates "${w[@]}")
}

complete -F _wv wv
