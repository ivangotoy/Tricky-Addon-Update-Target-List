###########################################
## This file is NOT a part of Tricky Store
###########################################

REPO="KOWX712/KsuWebUIStandalone"

MOD_ID="TA_utl"
TS_ID="tricky_store"
OMK_ID="oh_my_keymint"
TEES_ID="teesim"

# the runtime service.sh links into is the first one not disabled; a disabled one only when none is enabled
ID=
for id in "$TS_ID" "$OMK_ID" "$TEES_ID"; do
    [ -d "/data/adb/modules/$id" ] && [ ! -e "/data/adb/modules/$id/disable" ] && [ ! -e "/data/adb/modules/$id/remove" ] && { ID=$id; break; }
done
if [ -n "$ID" ]; then
    :
elif [ -d "/data/adb/modules/$TS_ID" ] && [ ! -e "/data/adb/modules/$TS_ID/remove" ]; then
    ID=$TS_ID
elif [ -d "/data/adb/modules/$OMK_ID" ] && [ ! -e "/data/adb/modules/$OMK_ID/remove" ]; then
    ID=$OMK_ID
elif [ -d "/data/adb/modules/$TEES_ID" ] && [ ! -e "/data/adb/modules/$TEES_ID/remove" ]; then
    ID=$TEES_ID
else
    echo "! Tricky Store not found"
    exit 1
fi
# the runtime shows this WebUI only through the webroot link service.sh made; otherwise TA_utl has it
[ -L "/data/adb/modules/$ID/webroot" ] || ID=$MOD_ID

manual_download() {
    echo "$1"
    sleep 3
    am start -a android.intent.action.VIEW -d "https://github.com/$REPO/releases"
    exit 1
}

# Launch KSUWebUI standalone or MMRL, open the KSUWebUI standalone releases page if both are not installed
if pm path io.github.a13e300.ksuwebui >/dev/null 2>&1; then
    echo "- Launching WebUI in KSUWebUIStandalone..."
    am start -n "io.github.a13e300.ksuwebui/.WebUIActivity" -e id "$ID"
elif pm path com.dergoogler.mmrl.wx > /dev/null 2>&1; then
    echo "- Launching WebUI in WebUI X..."
    # the activity was renamed across WebUI X releases (current name first); am prints "Error" for a missing one
    launched=
    for activity in .ui.webui.activity.NewProcessWebUIActivity .ui.webui.WebUIActivity .ui.activity.webui.WebUIActivity; do
        am start -n "com.dergoogler.mmrl.wx/$activity" -e MODULE_ID "$ID" -e MOD_ID "$ID" 2>&1 | grep -q "Error" || { launched=1; break; }
    done
    [ -n "$launched" ] || { echo "! WebUI X has none of the known WebUI activities"; exit 1; }
else
    echo "! No WebUI app found"
    manual_download "- Please download and install KSUWebUIStandalone from its releases page."
fi

echo "- WebUI launched successfully."
