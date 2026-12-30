package ph.sylvias.eatery.feasibility;

import android.graphics.Color;
import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final int CREAM = Color.parseColor("#FAF6EF");

    @Override
    public void onCreate(Bundle savedInstanceState) {
        EdgeToEdge.enable(this);
        super.onCreate(savedInstanceState);
        hideNativeActionBar();
        applyCreamSystemBars();
    }

    @Override
    public void onResume() {
        super.onResume();
        hideNativeActionBar();
        applyCreamSystemBars();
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
}
