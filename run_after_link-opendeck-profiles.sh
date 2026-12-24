#!/bin/bash
# OpenDeck names its profile folder after the Stream Deck's serial number.
# Keep the tracked profiles in ~/.config/opendeck/layout and link the folder of
# each connected deck to it, so the serial never ends up in this (public) repo.
# IDEMPOTENT: does nothing once the link exists.

set -eu

CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}/opendeck"
[ -d "$CONFIG/layout" ] || exit 0

for uevent in /sys/class/hidraw/*/device/uevent; do
    grep -qs '^HID_ID=.*:00000FD9:' "$uevent" || continue
    serial=$(sed -n 's/^HID_UNIQ=//p' "$uevent")
    [ -n "$serial" ] || continue

    link="$CONFIG/profiles/sd-$serial"
    [ -L "$link" ] && continue

    # A running OpenDeck would overwrite the layout with what it has in memory
    if pgrep -x opendeck >/dev/null; then
        echo "⚠️  Quit OpenDeck, then run 'chezmoi apply' again to link its profiles"
        exit 0
    fi

    mkdir -p "$CONFIG/profiles"
    if [ -e "$link" ]; then
        backup="$CONFIG/profiles-backup-$(date +%Y%m%d-%H%M%S)"
        mv "$link" "$backup"
        echo "Moved existing OpenDeck profiles to $backup"
    fi
    ln -s ../layout "$link"
    echo "✓ Linked OpenDeck profiles for the connected Stream Deck"
done
