#!/usr/bin/env tclsh
# questa_bridge.tcl - Debug bridge server for QuestaSim <-> VS Code DAP
#
# Usage inside QuestaSim:
#   do questa_bridge.tcl           ;# listen on default port 5100
#   do questa_bridge.tcl 6000      ;# listen on port 6000
#
# Wire protocol: 4-byte big-endian length prefix + Tcl dict payload
# No JSON. Both sides speak Tcl dict/list format natively.

namespace eval ::qbridge {
    variable server_sock ""
    variable client_sock ""
    variable recv_buf ""
    variable last_stop_file ""
    variable last_stop_line 0
    variable last_stop_module ""

    # ---------------------------------------------------------------
    # Socket server
    # ---------------------------------------------------------------

    proc start {port} {
        variable server_sock
        set server_sock [socket -server [list ::qbridge::on_accept] $port]
        puts "questa_bridge: listening on port $port"
    }

    proc on_accept {sock addr port} {
        variable client_sock
        if {$client_sock ne ""} {
            puts "questa_bridge: rejecting connection from $addr (already connected)"
            close $sock
            return
        }
        set client_sock $sock
        fconfigure $sock -translation binary -buffering full -blocking 0
        fileevent $sock readable [list ::qbridge::on_readable $sock]
        puts "questa_bridge: client connected from $addr:$port"
        send_event connected {}
    }

    proc on_readable {sock} {
        variable recv_buf

        if {[eof $sock]} {
            on_disconnect
            return
        }

        append recv_buf [read $sock]

        while {[string length $recv_buf] >= 4} {
            binary scan $recv_buf Iu msg_len
            set total [expr {4 + $msg_len}]
            if {[string length $recv_buf] < $total} break

            set payload [string range $recv_buf 4 [expr {$total - 1}]]
            set recv_buf [string range $recv_buf $total end]

            if {[catch {process_message $payload} err]} {
                puts "questa_bridge: error: $err"
            }
        }
    }

    proc on_disconnect {} {
        variable client_sock
        variable recv_buf
        if {$client_sock ne ""} {
            catch {close $client_sock}
            set client_sock ""
            set recv_buf ""
            puts "questa_bridge: client disconnected"
        }
    }

    # ---------------------------------------------------------------
    # Message send — just write the Tcl dict string, length-prefixed
    # ---------------------------------------------------------------

    proc send_msg {d} {
        variable client_sock
        if {$client_sock eq ""} return
        set payload [encoding convertto utf-8 $d]
        set len [string length $payload]
        set header [binary format Iu $len]
        puts -nonewline $client_sock "${header}${payload}"
        flush $client_sock
    }

    proc send_response {id ok body} {
        send_msg [dict create id $id type response success $ok body $body]
    }

    proc send_event {event body} {
        send_msg [dict create type event event $event body $body]
    }

    # ---------------------------------------------------------------
    # Message dispatch — payload is already a Tcl dict string
    # ---------------------------------------------------------------

    proc process_message {payload} {
        set id [dict get $payload id]
        set cmd [dict get $payload command]
        set a [dict get $payload args]

        # Blocking commands: send response first, then run the sim command.
        # The flush in send_response ensures the client gets the ack before
        # we block in run/step.
        switch -- $cmd {
            continue - step_in - step_over - step_out {
                send_response $id 1 {}
                cmd_$cmd
                return
            }
        }

        set ok 1
        set result {}

        if {[catch {
            switch -- $cmd {
                set_breakpoint    { set result [cmd_set_breakpoint $a] }
                remove_breakpoint { set result [cmd_remove_breakpoint $a] }
                pause             { set result [cmd_pause] }
                get_stacktrace    { set result [cmd_get_stacktrace] }
                get_variables     { set result [cmd_get_variables $a] }
                examine_signal    { set result [cmd_examine_signal $a] }
                find_signals      { set result [cmd_find_signals $a] }
                evaluate          { set result [cmd_evaluate $a] }
                get_status        { set result [cmd_get_status] }
                get_toplevel      { set result [cmd_get_toplevel] }
                disconnect        { set result [cmd_disconnect] }
                default           { error "unknown command: $cmd" }
            }
        } err]} {
            set ok 0
            set result [dict create error $err]
        }

        send_response $id $ok $result
    }

    # ---------------------------------------------------------------
    # Commands
    # ---------------------------------------------------------------

    proc cmd_set_breakpoint {a} {
        set file [file tail [dict get $a file]]
        set line [dict get $a line]
        if {[catch {bp $file $line} err]} {
            return [dict create verified 0 line $line error $err]
        }
        return [dict create verified 1 line $line]
    }

    proc cmd_remove_breakpoint {a} {
        catch {bd [file tail [dict get $a file]] [dict get $a line]}
        return {}
    }

    # After a blocking sim command returns, check state and notify client.
    proc after_sim_command {reason} {
        read_stop_location

        set status "unknown"
        catch {set status [runStatus]}
        if {$status eq "ready" || $status eq "break"} {
            variable last_stop_file
            variable last_stop_line
            send_event stopped [dict create \
                reason $reason file $last_stop_file line $last_stop_line]
        } else {
            send_event terminated [dict create reason $status]
        }
    }

    proc cmd_continue {} {
        catch {run -all}
        after_sim_command breakpoint
    }

    proc cmd_step_in {} {
        catch {step}
        after_sim_command step
    }

    proc cmd_step_over {} {
        catch {step -over}
        after_sim_command step
    }

    proc cmd_step_out {} {
        catch {step -out}
        after_sim_command step
    }

    proc cmd_pause {} {
        catch {stop}
        return {}
    }

    proc cmd_get_stacktrace {} {
        variable last_stop_file
        variable last_stop_line
        variable last_stop_module

        set frames {}

        # Try `where` for real call stack (task/function calls)
        if {![catch {set w [where]}]} {
            foreach wline [split $w "\n"] {
                set wline [string trim $wline "# \t\r"]
                if {$wline eq ""} continue
                # Skip directory/project info lines
                if {[string match "Current directory*" $wline]} continue
                if {[string match "Project is*" $wline]} continue
                # Try common QuestaSim stack frame patterns
                if {[regexp {(\S+)\s+at\s+(\S+)\s+line\s+(\d+)} $wline -> nm f l]} {
                    set f [file normalize [file join [pwd] $f]]
                    lappend frames [dict create \
                        index [llength $frames] name $nm file $f line $l]
                } elseif {[regexp {(\S+)\s+File:\s+(\S+)\s+Line:\s+(\d+)} $wline -> nm f l]} {
                    set f [file normalize [file join [pwd] $f]]
                    lappend frames [dict create \
                        index [llength $frames] name $nm file $f line $l]
                }
            }
        }

        # Fall back to transcript-based stop location
        if {[llength $frames] == 0 && $last_stop_file ne ""} {
            set name $last_stop_module
            if {$name eq ""} { set name [file tail $last_stop_file] }
            lappend frames [dict create \
                index 0 name $name \
                file $last_stop_file line $last_stop_line]
        }

        return [dict create frames $frames]
    }

    proc cmd_get_variables {a} {
        set path [dict get $a path]
        set vars {}

        # Check if path is a class object — expand members via describe
        set is_class 0
        if {![catch {set desc [describe $path]}]} {
            if {[regexp {^\s*class\s} $desc]} {
                set is_class 1
            }
        }

        if {$is_class} {
            # Parse class members from describe output
            foreach {mname mtype} [parse_class_members $desc] {
                set mpath "$path.$mname"
                set val ""
                catch {set val [examine $mpath]}
                set child 0
                catch {
                    set mdesc [describe $mpath]
                    if {[regexp {^\s*class\s} $mdesc]} {
                        set child 1
                    }
                }
                lappend vars [dict create \
                    name $mname value $val \
                    type $mtype hasChildren $child \
                    path $mpath]
            }
        } else {
            # Module/instance scope — examine -name finds signals + class objects
            if {![catch {set result [examine -name $path/*]}]} {
                foreach pair $result {
                    set vpath [lindex $pair 0]
                    set val [lindex $pair 1]
                    set short [lindex [split $vpath /] end]
                    set ti [get_type_info $vpath]
                    # For class objects, show type name instead of raw dump
                    if {[dict get $ti compound]} {
                        set val "([dict get $ti type])"
                    }
                    lappend vars [dict create \
                        name $short value $val \
                        type [dict get $ti type] \
                        hasChildren [dict get $ti compound] \
                        path $vpath]
                }
            }

            # Also find sub-instances
            if {![catch {set instances [find instances $path/*]}]} {
                foreach inst $instances {
                    set short [lindex [split $inst /] end]
                    lappend vars [dict create \
                        name $short value "(instance)" \
                        type module hasChildren 1 path $inst]
                }
            }
        }

        return [dict create variables $vars]
    }

    proc cmd_examine_signal {a} {
        set path [dict get $a path]
        set radix ""
        catch {set radix [dict get $a radix]}
        if {$radix ne ""} {
            return [dict create value [examine -$radix $path]]
        }
        return [dict create value [examine $path]]
    }

    proc cmd_find_signals {a} {
        set signals {}
        catch {set signals [find signals [dict get $a pattern]]}
        return [dict create signals $signals]
    }

    proc cmd_evaluate {a} {
        set expr_str [dict get $a expression]
        if {![catch {set val [examine $expr_str]}]} {
            return [dict create result $val]
        }
        return [dict create result [uplevel #0 $expr_str]]
    }

    proc cmd_get_status {} {
        set state unknown
        catch {set state [runStatus]}
        set time ""
        catch {set time [now]}
        return [dict create state $state time $time]
    }

    proc cmd_get_toplevel {} {
        set top {}
        if {![catch {set insts [find instances /*]}]} {
            foreach inst $insts {
                set path [lindex $inst 0]
                # Skip system/internal instances
                if {[string match "*#*" $path]} continue
                if {$path eq "/std"} continue
                if {[string match "*_sv_unit" $path]} continue
                lappend top $path
            }
        }
        return [dict create toplevel $top]
    }

    proc cmd_disconnect {} {
        after idle ::qbridge::on_disconnect
        return {}
    }

    # ---------------------------------------------------------------
    # Helpers
    # ---------------------------------------------------------------

    proc get_type_info {path} {
        set type unknown
        set compound 0
        if {[catch {set desc [describe $path]}]} {
            return [dict create type $type compound $compound]
        }
        set desc [string trim $desc]
        # Class object: "class /pkg::ClassName ..."
        if {[regexp {^class\s+(\S+)} $desc -> classname]} {
            # Strip package prefix for display
            set type [lindex [split $classname ::] end]
            return [dict create type $type compound 1]
        }
        # Signal: "Register [7:0]", "Register", "Net [3:0]", "int"
        if {[regexp {^(\S+)\s+\[(\d+):(\d+)\]} $desc -> t hi lo]} {
            set type "$t\[$hi:$lo\]"
        } elseif {[regexp {^(\S+)} $desc -> t]} {
            set type $t
        }
        if {[regexp -nocase {(struct|union|array|interface|record)} $desc]} {
            set compound 1
        }
        return [dict create type $type compound $compound]
    }

    # Parse class member declarations from describe output.
    # Returns flat list: name1 type1 name2 type2 ...
    proc parse_class_members {desc} {
        set members {}
        foreach line [split $desc "\n"] {
            set line [string trim $line "# \t\r"]
            if {$line eq ""} continue
            if {[regexp {^class\s} $line]} continue
            if {$line eq "endclass"} continue
            if {[regexp {^(function|task)\s} $line]} continue
            # "int id;" or "packed bit[7:0] data;" or "string name;"
            if {[regexp {^(.+?)\s+(\w+)\s*;} $line -> mtype mname]} {
                lappend members $mname $mtype
            }
        }
        return $members
    }

    # Read the last ~2KB of the transcript file and parse for stop location.
    # Must match the LAST occurrence since the transcript accumulates.
    proc read_stop_location {} {
        variable last_stop_file
        variable last_stop_line
        variable last_stop_module

        set last_stop_file ""
        set last_stop_line 0
        set last_stop_module ""

        set tpath "transcript"
        catch {set tpath [transcript file]}

        if {[catch {
            set f [open $tpath r]
            catch {seek $f -2000 end}
            set tail [read $f]
            close $f
        }]} return

        # Get ALL matches and take the last one
        set matches [regexp -all -inline {Stopped at (\S+) line (\d+)} $tail]
        if {[llength $matches] >= 3} {
            set sf [lindex $matches end-1]
            set sl [lindex $matches end]
            set last_stop_file [file normalize [file join [pwd] $sf]]
            set last_stop_line $sl
        }

        set modmatches [regexp -all -inline {Break in \w+ (\S+) at} $tail]
        if {[llength $modmatches] >= 2} {
            set last_stop_module [lindex $modmatches end]
        }
    }

    # Note: QuestaSim's `onbreak` only works inside macro context,
    # so we detect stops by checking state after run/step returns.
}

# ---------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------

proc qbridge_start {{port 5100}} {
    ::qbridge::start $port
}

if {[info exists 1]} {
    qbridge_start $1
} elseif {[info exists argc] && $argc >= 1} {
    qbridge_start [lindex $argv 0]
} else {
    qbridge_start 5100
}
