package ph.sylvias.eatery;

import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import androidx.activity.EdgeToEdge;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final int CREAM = Color.parseColor("#FAF6EF");
    private Boolean lastImeVisible = null;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        EdgeToEdge.enable(this);
        super.onCreate(savedInstanceState);
        hideNativeActionBar();
        applyCreamSystemBars();
        watchIme();
    }

    @Override
    public void onResume() {
        super.onResume();
        hideNativeActionBar();
        applyCreamSystemBars();
        watchIme();
        publishCurrentIme();
    }

    private void hideNativeActionBar() {
        if (getSupportActionBar() != null) {
            getSupportActionBar().hide();
        }
        if (getActionBar() != null) {
            getActionBar().hide();
        }
    }

    private void applyCreamSystemBars() {
        getWindow().getDecorView().setBackgroundColor(CREAM);
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        controller.setAppearanceLightStatusBars(true);
        controller.setAppearanceLightNavigationBars(true);
    }

    private void watchIme() {
        View root = getWindow().getDecorView();
        ViewCompat.setOnApplyWindowInsetsListener(root, (view, insets) -> {
            publishIme(insets.isVisible(WindowInsetsCompat.Type.ime()));
            return insets;
        });
        ViewCompat.requestApplyInsets(root);
    }

    private void publishCurrentIme() {
        WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(getWindow().getDecorView());
        if (insets != null) {
            publishIme(insets.isVisible(WindowInsetsCompat.Type.ime()));
        }
    }

    private void publishIme(boolean visible) {
        lastImeVisible = visible;
        if (getBridge() == null || getBridge().getWebView() == null) {
            lastImeVisible = null;
            return;
        }
        String state = visible ? "open" : "closed";
        getBridge().getWebView().post(() -> getBridge().getWebView().evaluateJavascript(
            "document.documentElement.setAttribute('data-sylvia-ime','" + state + "');window.dispatchEvent(new Event('sylvia-ime'));",
            null
        ));
    }
}
