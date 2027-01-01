#include <CoreFoundation/CoreFoundation.h>
#include <limits.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "collate_common.h"

static int32_t verbal_make_string(const uint8_t *bytes, size_t length, CFStringRef *out) {
    if (bytes == NULL && length != 0u) return 1;
    const UInt8 *pointer = (length == 0u) ? (const UInt8 *)"" : (const UInt8 *)bytes;
    CFStringRef string = CFStringCreateWithBytes(
        kCFAllocatorDefault,
        pointer,
        (CFIndex)length,
        kCFStringEncodingUTF8,
        false
    );
    if (string == NULL) return 1;
    *out = string;
    return 0;
}

int32_t verbal_collate_compare(const uint8_t *a, size_t a_len, const uint8_t *b, size_t b_len, int32_t *out) {
    if (out == NULL) return 4;
    if (a_len > (size_t)LONG_MAX || b_len > (size_t)LONG_MAX) return 6;
    CFStringRef sa = NULL;
    CFStringRef sb = NULL;
    int32_t status = verbal_make_string(a, a_len, &sa);
    if (status != 0) return status;
    status = verbal_make_string(b, b_len, &sb);
    if (status != 0) {
        CFRelease(sa);
        return status;
    }
    char locale_bytes[128];
    verbal_collate_locale(locale_bytes, sizeof(locale_bytes));
    CFStringRef locale_id = CFStringCreateWithCString(
        kCFAllocatorDefault,
        locale_bytes,
        kCFStringEncodingUTF8
    );
    if (locale_id == NULL) {
        CFRelease(sb);
        CFRelease(sa);
        return 2;
    }
    CFLocaleRef locale = CFLocaleCreate(kCFAllocatorDefault, locale_id);
    CFRelease(locale_id);
    if (locale == NULL) {
        CFRelease(sb);
        CFRelease(sa);
        return 2;
    }
    CFRange range = CFRangeMake(0, CFStringGetLength(sa));
    CFComparisonResult comparison = CFStringCompareWithOptionsAndLocale(sa, sb, range, 0, locale);
    CFRelease(locale);
    CFRelease(sb);
    CFRelease(sa);
    *out = (int32_t)comparison;
    return 0;
}
