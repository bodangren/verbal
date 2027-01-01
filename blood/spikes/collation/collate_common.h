#ifndef VERBAL_COLLATE_COMMON_H
#define VERBAL_COLLATE_COMMON_H

#include <stddef.h>
#include <stdlib.h>

static void verbal_collate_locale(char *out, size_t cap) {
    if (cap == 0u) return;
    const char *value = getenv("LC_ALL");
    if (value == NULL || value[0] == '\0') value = getenv("LC_MESSAGES");
    if (value == NULL || value[0] == '\0') value = getenv("LANG");
    if (value == NULL || value[0] == '\0') value = "en_US";
    size_t len = 0u;
    const char *p = value;
    while (*p != '\0' && *p != '.' && *p != '@') {
        if (len + 1u < cap) {
            out[len] = (*p == '_') ? '-' : *p;
            ++len;
        }
        ++p;
    }
    const char *modifier = p;
    while (*modifier != '\0' && *modifier != '@') ++modifier;
    if (*modifier == '@') {
        ++modifier;
        if (*modifier != '\0' && len + 1u < cap) {
            out[len] = '-';
            ++len;
        }
        while (*modifier != '\0') {
            if (len + 1u < cap) {
                out[len] = (*modifier == '_') ? '-' : *modifier;
                ++len;
            }
            ++modifier;
        }
    }
    if (len == 0u) {
        const char fallback[] = "en-US";
        size_t i = 0u;
        while (fallback[i] != '\0' && i + 1u < cap) {
            out[i] = fallback[i];
            ++i;
        }
        out[i] = '\0';
        return;
    }
    out[len] = '\0';
    if ((len == 1u && out[0] == 'C') ||
        (len == 5u && out[0] == 'P' && out[1] == 'O' && out[2] == 'S' && out[3] == 'I' && out[4] == 'X')) {
        const char fallback[] = "en-US";
        size_t i = 0u;
        while (fallback[i] != '\0' && i + 1u < cap) {
            out[i] = fallback[i];
            ++i;
        }
        out[i] = '\0';
    }
}

#endif
