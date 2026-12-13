package dev.instafy.studio;

import com.google.gson.Strictness;
import com.google.gson.stream.JsonReader;
import com.google.gson.stream.JsonToken;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;

/** Only an in-memory GLB 2.0 with one embedded BIN chunk may cross into the native renderer. */
final class ARModel {
    static final int MAX_BYTES = 12 * 1024 * 1024;

    private ARModel() {}

    static void validate(byte[] bytes) throws IOException {
        require(bytes.length >= 32 && bytes.length <= MAX_BYTES);
        ByteBuffer data = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN);
        require(data.getInt() == 0x46546c67 && data.getInt() == 2 && data.getInt() == bytes.length);
        int jsonSize = data.getInt();
        require(data.getInt() == 0x4e4f534a && jsonSize > 0 && jsonSize <= 2 * 1024 * 1024);
        require(jsonSize % 4 == 0 && jsonSize <= data.remaining() - 8);
        data.position(20 + jsonSize);
        int binSize = data.getInt();
        require(data.getInt() == 0x004e4942 && binSize > 0 && binSize % 4 == 0 && binSize == data.remaining());

        // Stream the metadata, including extension objects, to bound memory and catch escaped URI keys.
        try (JsonReader reader = new JsonReader(new InputStreamReader(
            new ByteArrayInputStream(bytes, 20, jsonSize), StandardCharsets.UTF_8.newDecoder()
        ))) {
            reader.setStrictness(Strictness.STRICT);
            reader.setNestingLimit(64);
            reader.beginObject();
            boolean gltf2 = false;
            boolean hasBuffer = false;
            boolean hasMeshes = false;
            while (reader.hasNext()) {
                String name = localName(reader);
                if (name.equals("asset")) {
                    reader.beginObject();
                    while (reader.hasNext()) {
                        if (localName(reader).equals("version")) {
                            require(reader.peek() == JsonToken.STRING && reader.nextString().equals("2.0"));
                            gltf2 = true;
                        } else {
                            readLocalValue(reader);
                        }
                    }
                    reader.endObject();
                } else if (name.equals("buffers")) {
                    require(!hasBuffer);
                    reader.beginArray();
                    reader.beginObject();
                    long length = 0;
                    while (reader.hasNext()) {
                        if (localName(reader).equals("byteLength")) {
                            require(reader.peek() == JsonToken.NUMBER);
                            length = reader.nextLong();
                        } else {
                            readLocalValue(reader);
                        }
                    }
                    require(length > 0 && length <= binSize && binSize - length <= 3);
                    reader.endObject();
                    reader.endArray();
                    hasBuffer = true;
                } else if (name.equals("meshes")) {
                    reader.beginArray();
                    require(reader.peek() == JsonToken.BEGIN_OBJECT);
                    while (reader.hasNext()) readLocalValue(reader);
                    reader.endArray();
                    hasMeshes = true;
                } else {
                    readLocalValue(reader);
                }
            }
            reader.endObject();
            require(gltf2 && hasBuffer && hasMeshes && reader.peek() == JsonToken.END_DOCUMENT);
        } catch (IllegalStateException | NumberFormatException e) {
            throw new IOException("Malformed GLB metadata", e);
        }
    }

    private static String localName(JsonReader reader) throws IOException {
        String name = reader.nextName();
        // Match the static subset accepted by the workspace, including direct bridge calls.
        switch (name) {
            case "extensions", "extensionsUsed", "extensionsRequired", "sparse", "animations", "skins", "targets":
                throw new IOException("Unsupported GLB feature");
            default:
                require(!name.equalsIgnoreCase("uri"));
        }
        return name;
    }

    private static void readLocalValue(JsonReader reader) throws IOException {
        switch (reader.peek()) {
            case BEGIN_OBJECT:
                reader.beginObject();
                while (reader.hasNext()) {
                    localName(reader);
                    readLocalValue(reader);
                }
                reader.endObject();
                break;
            case BEGIN_ARRAY:
                reader.beginArray();
                while (reader.hasNext()) readLocalValue(reader);
                reader.endArray();
                break;
            default:
                reader.skipValue();
        }
    }

    private static void require(boolean valid) throws IOException {
        if (!valid) throw new IOException("Expected a self-contained GLB model");
    }
}
