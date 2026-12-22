# __wv_spec and __wv_values (above) hold the command tree; nothing here runs until a completion is asked for.

# The value ref of flag $flag of command $cmdpath ("." for a switch); nothing when unknown.
function __wv_flag_ref -a cmdpath flag
    for row in (__wv_spec $cmdpath) (__wv_spec @global)
        set -l f (string split \t -- $row)
        if test "$f[1]" = f; and test "$f[2]" = "$flag"
            echo $f[3]
            return
        end
    end
end

function __wv_has_sub -a cmdpath word
    for row in (__wv_spec $cmdpath)
        set -l f (string split \t -- $row)
        test "$f[1]" = s; and test "$f[2]" = "$word"; and return 0
    end
    return 1
end

# The values of $ref, each prefixed with $prefix; $arg1 is the first positional (the key of `wv config set`).
# Playlist names come from a running daemon; `wv completions --playlists` never starts one.
function __wv_emit -a ref prefix arg1
    switch $ref
        case '' . -
            return
        case @files
            test -z "$prefix"; and __fish_complete_path (commandline -ct)
        case @playlists
            for v in (wv completions --playlists 2>/dev/null)
                printf '%s\n' "$prefix$v"
            end
        case @config-value
            __wv_emit "cfg:$arg1" "$prefix"
        case '*'
            for v in (__wv_values $ref)
                printf '%s\n' "$prefix$v"
            end
    end
end

function __wv_complete
    set -l tokens (commandline -xpc 2>/dev/null; or commandline -opc)
    set -e tokens[1]
    set -l cur (commandline -ct)
    set -l cmdpath wv
    set -l expect
    set -l arg1
    set -l npos 0
    for w in $tokens
        if test -n "$expect"
            set expect
            continue
        end
        switch $w
            case '-*=*'
            case '-*'
                set expect (__wv_flag_ref $cmdpath $w)
                test "$expect" = .; and set expect
            case '*'
                if test $npos -eq 0; and __wv_has_sub $cmdpath $w
                    set cmdpath "$cmdpath $w"
                else
                    set npos (math $npos + 1)
                    test $npos -eq 1; and set arg1 $w
                end
        end
    end
    if test -n "$expect"
        __wv_emit $expect '' "$arg1"
        return
    end
    switch $cur
        case '-*=*'
            set -l flag (string split -m1 = -- $cur)[1]
            __wv_emit "$(__wv_flag_ref $cmdpath $flag)" "$flag=" "$arg1"
            return
        case '-*'
            for row in (__wv_spec $cmdpath) (__wv_spec @global)
                set -l f (string split \t -- $row)
                test "$f[1]" = f; and printf '%s\t%s\n' $f[2] "$f[4]"
            end
            return
    end
    set -l refs
    for row in (__wv_spec $cmdpath)
        set -l f (string split \t -- $row)
        test $npos -eq 0; and test "$f[1]" = s; and printf '%s\t%s\n' $f[2] "$f[3]"
        test "$f[1]" = p; and set -a refs $f[2]
    end
    set -l n (math $npos + 1)
    set -q refs[$n]; and __wv_emit $refs[$n] '' "$arg1"
end

complete -c wv -f -a '(__wv_complete)'
