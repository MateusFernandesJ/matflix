package digital.ascenda.msflix;

import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.os.Environment;
import android.webkit.CookieManager;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.Map;

/**
 * Download de filmes em segundo plano no app.
 *
 * Usa o DownloadManager do sistema: o arquivo é gravado direto no disco, o
 * download continua com o app fechado, o sistema mostra a notificação de
 * progresso e retoma/repete sozinho em falhas de rede.
 */
@CapacitorPlugin(name = "MsDownload")
public class MsDownloadPlugin extends Plugin {

    private static final String PREFS = "ms_downloads";
    private static final String KEY_PREFIX = "d_";

    @PluginMethod
    public void download(PluginCall call) {
        String url = call.getString("url");
        String filename = call.getString("filename", "filme.mp4");
        String title = call.getString("title", filename);
        String mimeType = call.getString("mimeType", "video/mp4");

        if (url == null || !(url.startsWith("https://") || url.startsWith("http://"))) {
            call.reject("Endereço de download inválido.");
            return;
        }

        Context context = getContext();
        String cookie = CookieManager.getInstance().getCookie(url);
        if (cookie == null || cookie.isEmpty()) {
            call.reject("Sessão não encontrada. Entre novamente.");
            return;
        }

        DownloadManager dm = (DownloadManager) context.getSystemService(Context.DOWNLOAD_SERVICE);
        if (dm == null) {
            call.reject("Serviço de download indisponível.");
            return;
        }

        String safeName = uniqueFileName(context, sanitizeFileName(filename));
        try {
            File dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
            if (dir != null && !dir.exists()) {
                //noinspection ResultOfMethodCallIgnored
                dir.mkdirs();
            }

            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
            request.addRequestHeader("Cookie", cookie);
            request.addRequestHeader("Accept", "*/*");
            request.setTitle(title);
            request.setDescription(safeName);
            request.setMimeType(mimeType);
            request.setAllowedOverMetered(true);
            request.setAllowedOverRoaming(true);
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.setDestinationInExternalFilesDir(context, Environment.DIRECTORY_DOWNLOADS, safeName);

            long id = dm.enqueue(request);
            remember(context, id, title, safeName);

            JSObject ret = new JSObject();
            ret.put("id", id);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Não foi possível iniciar o download.", e);
        }
    }

    @PluginMethod
    public void list(PluginCall call) {
        Context context = getContext();
        DownloadManager dm = (DownloadManager) context.getSystemService(Context.DOWNLOAD_SERVICE);
        JSArray downloads = new JSArray();
        if (dm != null) {
            List<JSObject> items = new ArrayList<>();
            SharedPreferences prefs = prefs(context);
            for (Map.Entry<String, ?> entry : prefs.getAll().entrySet()) {
                String key = entry.getKey();
                if (!key.startsWith(KEY_PREFIX) || !key.endsWith("_title")) continue;
                long id;
                try {
                    id = Long.parseLong(key.substring(KEY_PREFIX.length(), key.length() - "_title".length()));
                } catch (NumberFormatException ignored) {
                    continue;
                }
                String title = String.valueOf(entry.getValue());
                String filename = prefs.getString(filenameKey(id), "");
                JSObject item = queryDownload(dm, id, title, filename == null ? "" : filename);
                if (item != null) items.add(item);
            }
            Collections.sort(items, new Comparator<JSObject>() {
                @Override
                public int compare(JSObject a, JSObject b) {
                    int pa = statusPriority(a.optString("status", "failed"));
                    int pb = statusPriority(b.optString("status", "failed"));
                    if (pa != pb) return pa - pb;
                    return Long.compare(b.optLong("id", 0), a.optLong("id", 0));
                }
            });
            for (JSObject item : items) downloads.put(item);
        }
        JSObject ret = new JSObject();
        ret.put("downloads", downloads);
        call.resolve(ret);
    }

    @PluginMethod
    public void remove(PluginCall call) {
        Long id = call.getLong("id");
        if (id == null) {
            call.reject("Download inválido.");
            return;
        }
        Context context = getContext();
        String filename = getFileName(context, id);
        DownloadManager dm = (DownloadManager) context.getSystemService(Context.DOWNLOAD_SERVICE);
        if (dm != null) {
            try {
                dm.remove(id);
            } catch (Exception ignored) {
                // Registro já removido pelo sistema.
            }
        }
        if (filename != null && !filename.isEmpty()) {
            File file = new File(downloadsDir(context), filename);
            if (file.exists()) {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
            }
        }
        forget(context, id);
        call.resolve();
    }

    @PluginMethod
    public void open(PluginCall call) {
        Long id = call.getLong("id");
        if (id == null) {
            call.reject("Download inválido.");
            return;
        }
        Context context = getContext();
        String filename = getFileName(context, id);
        if (filename == null || filename.isEmpty()) {
            call.reject("Arquivo não encontrado.");
            return;
        }
        File file = new File(downloadsDir(context), filename);
        if (!file.exists()) {
            call.reject("Arquivo não encontrado.");
            return;
        }
        try {
            Intent intent = new Intent(context, MsPlayerActivity.class);
            intent.putExtra(MsPlayerActivity.EXTRA_PATH, file.getAbsolutePath());
            intent.putExtra(MsPlayerActivity.EXTRA_MIME, mimeTypeFor(filename));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("Não foi possível abrir o vídeo.", e);
        }
    }

    private static JSObject queryDownload(DownloadManager dm, long id, String title, String filename) {
        Cursor cursor = dm.query(new DownloadManager.Query().setFilterById(id));
        if (cursor == null) return null;
        try {
            if (!cursor.moveToFirst()) return null;
            int rawStatus = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
            long bytes = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR));
            long total = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES));
            if (bytes < 0) bytes = 0;
            if (total < 0) total = 0;

            String status;
            switch (rawStatus) {
                case DownloadManager.STATUS_PENDING:
                    status = "pending";
                    break;
                case DownloadManager.STATUS_RUNNING:
                    status = "running";
                    break;
                case DownloadManager.STATUS_PAUSED:
                    status = "paused";
                    break;
                case DownloadManager.STATUS_SUCCESSFUL:
                    status = "successful";
                    break;
                default:
                    status = "failed";
                    break;
            }

            int progress = "successful".equals(status) ? 100 : (total > 0 ? (int) Math.min(100, (bytes * 100) / total) : 0);
            String localUri = "";
            if ("successful".equals(status)) {
                Uri uri = dm.getUriForDownloadedFile(id);
                if (uri != null) localUri = uri.toString();
            }

            JSObject item = new JSObject();
            item.put("id", id);
            item.put("title", title);
            item.put("filename", filename);
            item.put("status", status);
            item.put("bytesDownloaded", bytes);
            item.put("totalBytes", total);
            item.put("progress", progress);
            item.put("localUri", localUri);
            return item;
        } finally {
            cursor.close();
        }
    }

    private static int statusPriority(String status) {
        if ("running".equals(status)) return 0;
        if ("pending".equals(status)) return 1;
        if ("paused".equals(status)) return 2;
        if ("successful".equals(status)) return 3;
        return 4;
    }

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static String filenameKey(long id) {
        return KEY_PREFIX + id + "_name";
    }

    private static void remember(Context context, long id, String title, String filename) {
        prefs(context)
            .edit()
            .putString(KEY_PREFIX + id + "_title", title)
            .putString(filenameKey(id), filename)
            .apply();
    }

    private static void forget(Context context, long id) {
        prefs(context)
            .edit()
            .remove(KEY_PREFIX + id + "_title")
            .remove(filenameKey(id))
            .apply();
    }

    private static String getFileName(Context context, long id) {
        return prefs(context).getString(filenameKey(id), null);
    }

    private static File downloadsDir(Context context) {
        File dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        return dir != null ? dir : context.getFilesDir();
    }

    private static String sanitizeFileName(String raw) {
        String base = raw == null ? "" : raw;
        int slash = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'));
        if (slash >= 0) base = base.substring(slash + 1);
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < base.length(); i += 1) {
            char c = base.charAt(i);
            if (c >= ' ' && "\"\\/:*?<>|;".indexOf(c) < 0) out.append(c);
        }
        String clean = out.toString().trim();
        while (clean.startsWith(".")) clean = clean.substring(1);
        if (clean.isEmpty()) clean = "filme.mp4";
        if (!clean.contains(".")) clean = clean + ".mp4";
        if (clean.length() > 120) {
            int dot = clean.lastIndexOf('.');
            String ext = dot > 0 && clean.length() - dot <= 9 ? clean.substring(dot) : "";
            clean = clean.substring(0, 120 - ext.length()).replaceAll("[.\\s]+$", "") + ext;
        }
        return clean;
    }

    private static String uniqueFileName(Context context, String name) {
        File dir = downloadsDir(context);
        File candidate = new File(dir, name);
        if (!candidate.exists()) return name;
        int dot = name.lastIndexOf('.');
        String stem = dot > 0 ? name.substring(0, dot) : name;
        String ext = dot > 0 ? name.substring(dot) : "";
        for (int i = 2; i < 1000; i += 1) {
            String next = stem + " (" + i + ")" + ext;
            if (!new File(dir, next).exists()) return next;
        }
        return System.currentTimeMillis() + "_" + name;
    }

    private static String mimeTypeFor(String filename) {
        String lower = filename.toLowerCase();
        if (lower.endsWith(".mkv")) return "video/x-matroska";
        if (lower.endsWith(".webm")) return "video/webm";
        return "video/mp4";
    }
}
