# Patty logo

The puffin's head and wing form a P. Its beak and the orange cursor form the terminal prompt `>_`.

| File | Use |
| --- | --- |
| [patty-icon.svg](patty-icon.svg) | Scalable mark for the startup screen and empty workspace |
| [patty-icon.png](patty-icon.png) | Transparent 1024 × 1024 export |
| [patty-icon.ico](patty-icon.ico) | Windows icon with 16, 20, 24, 32, 40, 48, 64, 128 and 256 px frames |
| [patty-lockup.svg](patty-lockup.svg) | Mark and lettering for light backgrounds |
| [patty-lockup-dark.svg](patty-lockup-dark.svg) | Mark and lettering for dark backgrounds |

Keep `src/renderer/public/patty-icon.svg` identical to `patty-icon.svg`.

The Windows application, installer and uninstaller share `resources/icon.ico`. The webview uses `src/renderer/public/icon.ico` as its favicon. Keep both copies identical to `patty-icon.ico` to preserve the pixel alignment of the eye and cursor at small sizes.
