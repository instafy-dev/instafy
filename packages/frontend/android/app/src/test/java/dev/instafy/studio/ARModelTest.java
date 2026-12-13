package dev.instafy.studio;

import static org.junit.Assert.assertThrows;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import org.junit.Test;

public class ARModelTest {
    private static final String BASE =
        "{\"asset\":{\"version\":\"2.0\"},\"meshes\":[{}],\"buffers\":[{\"byteLength\":3}]";

    private byte[] glb(String json) {
        byte[] text = json.getBytes(StandardCharsets.UTF_8);
        int size = (text.length + 3) & ~3;
        ByteBuffer data = ByteBuffer.allocate(32 + size).order(ByteOrder.LITTLE_ENDIAN);
        data.putInt(0x46546c67).putInt(2).putInt(data.capacity());
        data.putInt(size).putInt(0x4e4f534a).put(text);
        while (data.position() % 4 != 0) data.put((byte) ' ');
        return data.putInt(4).putInt(0x004e4942).putInt(0).array();
    }

    @Test
    public void acceptsEmbeddedBufferWithPadding() throws IOException {
        ARModel.validate(glb(BASE + ",\"images\":[{\"bufferView\":1}]}"));
    }

    @Test
    public void rejectsUrisInBuffersImagesAndNestedMetadata() {
        for (String json : new String[] {
            BASE.replace("\"byteLength\"", "\"uri\":\"../file.bin\",\"byteLength\"") + "}",
            BASE + ",\"images\":[{\"u\\u0072i\":\"https://invalid.example/texture\"}]}",
            BASE + ",\"extras\":{\"nested\":[{\"uri\":\"file:///private\"}]}}",
            BASE + ",\"images\":[{\"uri\":\"data:image/png;base64,AAAA\"}]}"
        }) {
            assertThrows(IOException.class, () -> ARModel.validate(glb(json)));
        }
    }

    @Test
    public void rejectsMultipleBuffersAndInvalidLengths() {
        assertThrows(IOException.class, () -> ARModel.validate(glb(BASE.replace(":3}", ":3},{\"byteLength\":4}") + "}")));
        assertThrows(IOException.class, () -> ARModel.validate(glb(BASE.replace(":3", ":8") + "}")));
        assertThrows(IOException.class, () -> ARModel.validate(glb(BASE + "}{}")));
    }

    @Test
    public void rejectsOversizeTruncatedOrCorruptContainer() {
        assertThrows(IOException.class, () -> ARModel.validate(new byte[ARModel.MAX_BYTES + 1]));
        assertThrows(IOException.class, () -> ARModel.validate(new byte[20]));
        byte[] valid = glb(BASE + "}");
        for (int offset : new int[] {0, 4, 8, 12, 16, valid.length - 12, valid.length - 8}) {
            byte[] corrupt = valid.clone();
            corrupt[offset] ^= 1;
            assertThrows(IOException.class, () -> ARModel.validate(corrupt));
        }
    }

    @Test
    public void rejectsDeeplyNestedMetadata() {
        String json = BASE + ",\"extras\":" + "[".repeat(80) + "0" + "]".repeat(80) + "}";
        assertThrows(IOException.class, () -> ARModel.validate(glb(json)));
    }

    @Test
    public void rejectsInvalidVersionsAndUnsupportedModelFeatures() {
        assertThrows(IOException.class, () -> ARModel.validate(glb(BASE.replace("2.0", "1.0") + "}")));
        assertThrows(IOException.class, () -> ARModel.validate(glb(BASE + ",\"animations\":[]}")));
        assertThrows(IOException.class, () -> ARModel.validate(glb(BASE + ",\"extensionsUsed\":[\"KHR_draco_mesh_compression\"]}")));
    }
}
