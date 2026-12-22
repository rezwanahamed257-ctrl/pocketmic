package com.pocketmic.app;

import java.io.BufferedInputStream;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.util.Base64;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.TrustManagerFactory;

/**
 * Tiny WebSocket client for PocketMic. No third-party libraries: plain TLS to
 * the PC, trusted only through the PC's own local CA, then RFC 6455 frames.
 */
public final class WsClient {
    public interface Listener {
        void onOpen();
        void onText(String text);
        void onClose(String why);
    }

    private final String host;
    private final int port;
    private final String token;
    private final byte[] caPem;
    private final SecureRandom random = new SecureRandom();
    private final Object sendLock = new Object();
    private volatile boolean closed = false;
    private SSLSocket socket;
    private InputStream in;
    private OutputStream out;
    private Listener listener;

    public WsClient(String host, int port, String token, byte[] caPem) {
        this.host = host;
        this.port = port;
        this.token = token;
        this.caPem = caPem;
    }

    /** Small HTTP GET over the LAN setup port. Returns the body, or throws. */
    public static byte[] fetch(String host, int port, String path, int maxBytes) throws IOException {
        Socket s = new Socket();
        try {
            s.connect(new InetSocketAddress(host, port), 3000);
            s.setSoTimeout(4000);
            OutputStream o = s.getOutputStream();
            String req = "GET " + path + " HTTP/1.1\r\nHost: " + host + ":" + port
                    + "\r\nConnection: close\r\n\r\n";
            o.write(req.getBytes("US-ASCII"));
            o.flush();
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] b = new byte[8192];
            int n;
            InputStream is = s.getInputStream();
            while ((n = is.read(b)) > 0) {
                buf.write(b, 0, n);
                if (buf.size() > maxBytes + 8192) throw new IOException("response too large");
            }
            byte[] all = buf.toByteArray();
            int body = -1;
            for (int i = 0; i + 3 < all.length && i < 4096; i++) {
                if (all[i] == '\r' && all[i + 1] == '\n' && all[i + 2] == '\r' && all[i + 3] == '\n') {
                    body = i + 4;
                    break;
                }
            }
            if (body < 0) throw new IOException("bad HTTP response");
            String head = new String(all, 0, body, "ISO-8859-1");
            if (!head.contains(" 200")) {
                int end = head.indexOf('\r');
                throw new IOException("HTTP " + (end > 0 ? head.substring(0, end) : "error"));
            }
            byte[] out = new byte[all.length - body];
            System.arraycopy(all, body, out, 0, out.length);
            if (out.length > maxBytes) throw new IOException("response too large");
            return out;
        } finally {
            try {
                s.close();
            } catch (IOException ignored) {
            }
        }
    }

    /** Download the PC's CA certificate from the plain HTTP setup page. */
    public static byte[] fetchCa(String host, int setupPort) throws IOException {
        byte[] body = fetch(host, setupPort, "/pocketmic-ca.crt", 16384);
        // The PC serves the CA as DER; a PEM copy is accepted too.
        String text = new String(body, "ISO-8859-1");
        int a = text.indexOf("-----BEGIN CERTIFICATE-----");
        int z = text.indexOf("-----END CERTIFICATE-----");
        if (a >= 0 && z > a) {
            int end = z + "-----END CERTIFICATE-----".length();
            byte[] pem = new byte[end - a];
            System.arraycopy(body, a, pem, 0, pem.length);
            return pem;
        }
        return body;
    }

    /** Connect inside the tap that started the service: Android 14+ allows mic FGS from foreground. */
    public void connect(Listener l, int timeoutMs) throws IOException {
        this.listener = l;
        SSLSocket ssl = null;
        try {
            CertificateFactory cf = CertificateFactory.getInstance("X.509");
            Certificate ca = cf.generateCertificate(new ByteArrayInputStream(caPem));
            KeyStore ks = KeyStore.getInstance(KeyStore.getDefaultType());
            ks.load(null, null);
            ks.setCertificateEntry("pocketmic", ca);
            TrustManagerFactory tmf =
                    TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
            tmf.init(ks);
            SSLContext ctx = SSLContext.getInstance("TLS");
            ctx.init(null, tmf.getTrustManagers(), random);

            Socket raw = new Socket();
            raw.connect(new InetSocketAddress(host, port), timeoutMs);
            raw.setSoTimeout(timeoutMs);
            ssl = (SSLSocket) ctx.getSocketFactory().createSocket(raw, host, port, true);
            ssl.setUseClientMode(true);
            SSLParameters params = ssl.getSSLParameters();
            params.setEndpointIdentificationAlgorithm("HTTPS");
            ssl.setSSLParameters(params);
            ssl.startHandshake();

            in = new BufferedInputStream(ssl.getInputStream());
            out = ssl.getOutputStream();

            byte[] nonce = new byte[16];
            random.nextBytes(nonce);
            String key = Base64.getEncoder().encodeToString(nonce);
            String req = "GET /ws?t=" + token + " HTTP/1.1\r\n"
                    + "Host: " + host + ":" + port + "\r\n"
                    + "Upgrade: websocket\r\n"
                    + "Connection: Upgrade\r\n"
                    + "Sec-WebSocket-Key: " + key + "\r\n"
                    + "Sec-WebSocket-Version: 13\r\n\r\n";
            out.write(req.getBytes("US-ASCII"));
            out.flush();
            String status = readHeaders(in);
            if (status == null || !status.contains(" 101")) {
                throw new IOException("PC refused the link: " + (status == null ? "closed" : status));
            }
            socket = ssl;
            ssl.setSoTimeout(0);
            if (listener != null) listener.onOpen();
        } catch (IOException e) {
            closeQuietly(ssl);
            throw e;
        } catch (Exception e) {
            closeQuietly(ssl);
            throw new IOException("TLS: " + e.getMessage(), e);
        }
    }

    private static void closeQuietly(Socket s) {
        if (s != null) {
            try {
                s.close();
            } catch (IOException ignored) {
            }
        }
    }

    private static String readHeaders(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        int c3 = -1, c2 = -1, c1 = -1;
        while (b.size() < 8192) {
            int ch = in.read();
            if (ch < 0) throw new EOFException("closed during handshake");
            b.write(ch);
            if (c3 == '\r' && c2 == '\n' && c1 == '\r' && ch == '\n') break;
            c3 = c2;
            c2 = c1;
            c1 = ch;
        }
        return b.toString("ISO-8859-1");
    }

    /** Blocking read loop; call on a dedicated thread. Returns after onClose. */
    public void readLoop() {
        String why = "closed";
        try {
            while (!closed) {
                int b0 = in.read();
                if (b0 < 0) {
                    why = "PC closed the link";
                    break;
                }
                int b1 = in.read();
                if (b1 < 0) {
                    why = "PC closed the link";
                    break;
                }
                int opcode = b0 & 0x0f;
                boolean masked = (b1 & 0x80) != 0;
                long len = b1 & 0x7f;
                if (len == 126) {
                    len = ((long) (in.read() & 0xff) << 8) | (in.read() & 0xff);
                } else if (len == 127) {
                    len = 0;
                    for (int i = 0; i < 8; i++) len = (len << 8) | (in.read() & 0xff);
                }
                if (len < 0 || len > 1_000_000) {
                    why = "bad frame from PC";
                    break;
                }
                byte[] mask = null;
                if (masked) {
                    mask = new byte[4];
                    readFully(in, mask, 0, 4);
                }
                byte[] payload = new byte[(int) len];
                readFully(in, payload, 0, payload.length);
                if (mask != null) {
                    for (int i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
                }
                if (opcode == 0x1) {
                    String text = new String(payload, "UTF-8");
                    if (listener != null) listener.onText(text);
                } else if (opcode == 0x8) {
                    String detail = "";
                    if (payload.length >= 2) {
                        int code = ((payload[0] & 0xff) << 8) | (payload[1] & 0xff);
                        detail = " (" + code + ")";
                    }
                    why = "closed by PC" + detail;
                    break;
                } else if (opcode == 0x9) {
                    sendFrame(0xA, payload, 0, payload.length);
                }
            }
        } catch (IOException e) {
            why = closed ? "closed" : "link lost: " + e.getMessage();
        } finally {
            close();
            if (listener != null) listener.onClose(why);
        }
    }

    private static void readFully(InputStream in, byte[] buf, int off, int len) throws IOException {
        int got = 0;
        while (got < len) {
            int n = in.read(buf, off + got, len - got);
            if (n < 0) throw new EOFException("stream ended");
            got += n;
        }
    }

    public void sendBinary(byte[] data, int off, int len) throws IOException {
        sendFrame(0x2, data, off, len);
    }

    public void sendText(String text) throws IOException {
        byte[] b = text.getBytes("UTF-8");
        sendFrame(0x1, b, 0, b.length);
    }

    private void sendFrame(int opcode, byte[] data, int off, int len) throws IOException {
        synchronized (sendLock) {
            if (closed || socket == null || out == null) throw new IOException("not connected");
            byte[] mask = new byte[4];
            random.nextBytes(mask);
            byte[] hdr;
            if (len <= 125) {
                hdr = new byte[6];
                hdr[1] = (byte) (0x80 | len);
                System.arraycopy(mask, 0, hdr, 2, 4);
            } else if (len <= 65535) {
                hdr = new byte[8];
                hdr[1] = (byte) (0x80 | 126);
                hdr[2] = (byte) (len >> 8);
                hdr[3] = (byte) len;
                System.arraycopy(mask, 0, hdr, 4, 4);
            } else {
                hdr = new byte[14];
                hdr[1] = (byte) (0x80 | 127);
                long l = len;
                for (int i = 0; i < 8; i++) hdr[2 + i] = (byte) (l >> (56 - 8 * i));
                System.arraycopy(mask, 0, hdr, 10, 4);
            }
            hdr[0] = (byte) (0x80 | opcode);
            byte[] body = new byte[len];
            for (int i = 0; i < len; i++) body[i] = (byte) (data[off + i] ^ mask[i & 3]);
            out.write(hdr);
            out.write(body);
            out.flush();
        }
    }

    public void close() {
        if (closed) return;
        closed = true;
        try {
            synchronized (sendLock) {
                if (out != null) {
                    byte[] mask = new byte[4];
                    random.nextBytes(mask);
                    byte[] hdr = new byte[] {
                        (byte) 0x88, (byte) (0x80 | 2),
                        mask[0], mask[1], mask[2], mask[3],
                        (byte) (0x03 ^ mask[0]), (byte) (0xe8 ^ mask[1])
                    };
                    out.write(hdr);
                    out.flush();
                }
            }
        } catch (IOException ignored) {
        }
        closeQuietly(socket);
        socket = null;
        out = null;
        in = null;
    }
}
