package io.github.willvar.vista;

import android.view.InputDevice;
import android.view.KeyEvent;

final class AndroidKeyboard {
    private AndroidKeyboard() { }

    static KeyEvent composerShortcut(KeyEvent event) {
        int key = event.getKeyCode(), action = event.getAction();
        if ((key != KeyEvent.KEYCODE_ENTER && key != KeyEvent.KEYCODE_NUMPAD_ENTER)
                || (action != KeyEvent.ACTION_DOWN && action != KeyEvent.ACTION_UP)
                || !event.hasNoModifiers() || event.isCanceled()
                || (event.getFlags() & (KeyEvent.FLAG_SOFT_KEYBOARD | KeyEvent.FLAG_FALLBACK)) != 0
                || event.getDeviceId() < 0 || !event.isFromSource(InputDevice.SOURCE_KEYBOARD)) {
            return event;
        }
        InputDevice device = event.getDevice();
        if (device == null || device.isVirtual() || device.getKeyboardType() != InputDevice.KEYBOARD_TYPE_ALPHABETIC) {
            return event;
        }
        // Keep the real event and use the WebUI's existing Ctrl+Enter path.
        // Preserve action, repeat and flags so the usual composing/send guards still apply.
        return new KeyEvent(event.getDownTime(), event.getEventTime(), action, key,
                event.getRepeatCount(), event.getMetaState() | KeyEvent.META_CTRL_ON,
                event.getDeviceId(), event.getScanCode(), event.getFlags(), event.getSource());
    }
}
