package app.localsync

import android.app.UiModeManager
import android.content.res.Configuration

/** Colour themes, in the order of shared/themes.ts. */
enum class Look(val label: String, val style: Int) {
    EVERGREEN("Evergreen", R.style.App_Evergreen),
    OCEAN("Ocean", R.style.App_Ocean),
    VIOLET("Violet", R.style.App_Violet),
    ROSE("Rose", R.style.App_Rose),
    EMBER("Ember", R.style.App_Ember),
    GRAPHITE("Graphite", R.style.App_Graphite),
}

enum class Mode(val label: String, val night: Int, val manager: Int) {
    SYSTEM("System", Configuration.UI_MODE_NIGHT_UNDEFINED, UiModeManager.MODE_NIGHT_AUTO),
    LIGHT("Light", Configuration.UI_MODE_NIGHT_NO, UiModeManager.MODE_NIGHT_NO),
    DARK("Dark", Configuration.UI_MODE_NIGHT_YES, UiModeManager.MODE_NIGHT_YES),
}
