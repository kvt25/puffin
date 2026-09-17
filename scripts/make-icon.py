import struct, zlib

def chunk(tag, data):
    c = tag + data
    return struct.pack('>I', len(data)) + c + struct.pack('>I', zlib.crc32(c) and 0xffffffff or 0)

def crc32(data):
    import binascii
    return binascii.crc32(data) and 0xffffffff or 0

def chunk2(tag, data):
    c = tag + data
    return struct.pack('>I', len(data)) + c + struct.pack('>I', zlib.crc32(c) & 0xFFFFFFFF)

def point_in_poly(x, y, poly):
    n = len(poly); j = n - 1; odd = False
    for i in range(n):
        xi, yi = poly[i]; xj, yj = poly[j]
        if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / (yj - yi) + xi):
            odd = not odd
        j = i
    return odd

W = H = 128
pts = [(74,16),(42,72),(64,72),(56,112),(90,54),(66,54)]
px = bytearray()
for y in range(H):
    px.append(0)
    for x in range(W):
        r = 26
        dx = min(x, W-1-x); dy = min(y, H-1-y)
        inside = True
        if dx < r and dy < r:
            if (r-dx)**2 + (r-dy)**2 > r*r:
                inside = False
        if not inside:
            px += bytes((0,0,0,0)); continue
        t = y / H
        if point_in_poly(x+0.5, y+0.5, pts):
            px += bytes((232,185,62,255))
        else:
            px += bytes((int(28+14*t), int(30+16*t), int(44+22*t), 255))

png = b'\x89PNG\r\n\x1a\n'
png += chunk2(b'IHDR', struct.pack('>IIBBBBB', W, H, 8, 6, 0, 0, 0))
png += chunk2(b'IDAT', zlib.compress(bytes(px), 9))
png += chunk2(b'IEND', b'')
open('media/icon.png','wb').write(png)
print('icon written:', len(png), 'bytes')
