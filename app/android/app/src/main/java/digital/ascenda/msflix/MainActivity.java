package digital.ascenda.msflix;

import android.os.Bundle;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(MsDownloadPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);

        // O botão voltar do Android nunca fecha o app: o JavaScript decide se fecha
        // um diálogo/player/detalhe ou volta uma tela; na home, não faz nada.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                if (webView != null) {
                    webView.evaluateJavascript(
                        "window.dispatchEvent(new Event('msflix:hardware-back'))",
                        null
                    );
                }
            }
        });
    }
}
