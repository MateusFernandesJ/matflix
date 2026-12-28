package digital.ascenda.msflix;

import android.app.Activity;
import android.content.pm.ActivityInfo;
import android.os.Bundle;
import android.view.View;
import android.view.WindowManager;
import android.widget.MediaController;
import android.widget.Toast;
import android.widget.VideoView;

import java.io.File;

/** Player nativo para os filmes baixados no aparelho (funciona sem internet). */
public class MsPlayerActivity extends Activity {

    public static final String EXTRA_PATH = "path";
    public static final String EXTRA_MIME = "mime";

    private VideoView videoView;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().setFlags(
            WindowManager.LayoutParams.FLAG_FULLSCREEN,
            WindowManager.LayoutParams.FLAG_FULLSCREEN
        );
        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);

        String path = getIntent().getStringExtra(EXTRA_PATH);
        if (path == null || path.isEmpty() || !new File(path).exists()) {
            Toast.makeText(this, "Arquivo não encontrado.", Toast.LENGTH_SHORT).show();
            finish();
            return;
        }

        videoView = new VideoView(this);
        videoView.setBackgroundColor(0xFF000000);
        MediaController controller = new MediaController(this);
        controller.setAnchorView(videoView);
        videoView.setMediaController(controller);
        videoView.setVideoPath(path);
        videoView.setOnPreparedListener(mp -> {
            mp.setLooping(false);
            videoView.start();
        });
        videoView.setOnCompletionListener(mp -> finish());
        videoView.setOnErrorListener((mp, what, extra) -> {
            Toast.makeText(this, "Não foi possível reproduzir este vídeo.", Toast.LENGTH_LONG).show();
            finish();
            return true;
        });
        setContentView(videoView);
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (videoView != null && videoView.isPlaying()) videoView.pause();
    }

    @Override
    protected void onDestroy() {
        if (videoView != null) {
            videoView.stopPlayback();
            videoView = null;
        }
        super.onDestroy();
    }
}
