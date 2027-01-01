#define _POSIX_C_SOURCE 200809L

#include <dlfcn.h>
#include <glob.h>
#include <limits.h>
#include <pthread.h>
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "collate_common.h"

typedef void *(*verbal_ucol_open_fn)(const char *, int32_t *);
typedef int32_t (*verbal_ucol_strcoll_utf8_fn)(const void *, const char *, int32_t, const char *, int32_t, int32_t *);
typedef void (*verbal_ucol_close_fn)(void *);

typedef struct {
    void *handle;
    verbal_ucol_open_fn open;
    verbal_ucol_strcoll_utf8_fn strcoll_utf8;
    verbal_ucol_close_fn close;
    void *collator;
    int32_t error;
} verbal_collator_state;

typedef struct {
    char path[1024];
    unsigned int major;
} verbal_icu_candidate;

static verbal_collator_state verbal_state;
static pthread_once_t verbal_once = PTHREAD_ONCE_INIT;
static pthread_mutex_t verbal_lock = PTHREAD_MUTEX_INITIALIZER;

static int verbal_parse_major(const char *path, unsigned int *major_out) {
    const char *prefix = "libicui18n.so.";
    const char *base = strrchr(path, '/');
    base = (base == NULL) ? path : base + 1;
    if (strncmp(base, prefix, strlen(prefix)) != 0) return 0;
    const char *digits = base + strlen(prefix);
    if (*digits == '\0') return 0;
    unsigned long value = 0u;
    for (const char *p = digits; *p != '\0'; ++p) {
        if (*p < '0' || *p > '9') return 0;
        value = value * 10u + (unsigned long)(*p - '0');
        if (value > 9999u) return 0;
    }
    *major_out = (unsigned int)value;
    return 1;
}

static int verbal_compare_candidate(const void *left, const void *right) {
    const verbal_icu_candidate *a = (const verbal_icu_candidate *)left;
    const verbal_icu_candidate *b = (const verbal_icu_candidate *)right;
    if (a->major != b->major) return (a->major > b->major) ? -1 : 1;
    return strcmp(a->path, b->path);
}

static int verbal_load_fn(void *handle, const char *name, void *out, size_t out_size) {
    dlerror();
    void *symbol = dlsym(handle, name);
    if (dlerror() != NULL || symbol == NULL) return 0;
    if (out_size != sizeof(symbol)) return 0;
    memcpy(out, &symbol, out_size);
    return 1;
}

static void verbal_init(void) {
    static const char *patterns[] = {
        "/usr/lib/*-linux-gnu/libicui18n.so.*",
        "/lib/*-linux-gnu/libicui18n.so.*",
        "/usr/lib64/libicui18n.so.*",
        "/usr/lib/libicui18n.so.*",
        "/lib64/libicui18n.so.*",
        "/lib/libicui18n.so.*",
        "/usr/local/lib/libicui18n.so.*",
        "/usr/local/lib64/libicui18n.so.*",
    };
    verbal_icu_candidate candidates[32];
    size_t count = 0u;
    for (size_t pattern_index = 0u; pattern_index < sizeof(patterns) / sizeof(patterns[0]); ++pattern_index) {
        glob_t matches;
        memset(&matches, 0, sizeof(matches));
        int matched = glob(patterns[pattern_index], 0, NULL, &matches);
        if (matched == 0) {
            for (size_t path_index = 0u; path_index < matches.gl_pathc && count < 32u; ++path_index) {
                unsigned int major = 0u;
                if (!verbal_parse_major(matches.gl_pathv[path_index], &major)) continue;
                int length = snprintf(candidates[count].path, sizeof(candidates[count].path), "%s", matches.gl_pathv[path_index]);
                if (length <= 0 || (size_t)length >= sizeof(candidates[count].path)) continue;
                candidates[count].major = major;
                ++count;
            }
        }
        globfree(&matches);
    }
    qsort(candidates, count, sizeof(candidates[0]), verbal_compare_candidate);
    char locale[128];
    verbal_collate_locale(locale, sizeof(locale));
    for (size_t index = 0u; index < count; ++index) {
        void *handle = dlopen(candidates[index].path, RTLD_NOW | RTLD_LOCAL);
        if (handle == NULL) continue;
        char open_name[64];
        char strcoll_name[64];
        char close_name[64];
        snprintf(open_name, sizeof(open_name), "ucol_open_%u", candidates[index].major);
        snprintf(strcoll_name, sizeof(strcoll_name), "ucol_strcollUTF8_%u", candidates[index].major);
        snprintf(close_name, sizeof(close_name), "ucol_close_%u", candidates[index].major);
        verbal_ucol_open_fn open_fn = NULL;
        verbal_ucol_strcoll_utf8_fn strcoll_fn = NULL;
        verbal_ucol_close_fn close_fn = NULL;
        if (!verbal_load_fn(handle, open_name, &open_fn, sizeof(open_fn)) ||
            !verbal_load_fn(handle, strcoll_name, &strcoll_fn, sizeof(strcoll_fn)) ||
            !verbal_load_fn(handle, close_name, &close_fn, sizeof(close_fn))) {
            dlclose(handle);
            continue;
        }
        int32_t status = 0;
        void *collator = open_fn(locale, &status);
        if (collator == NULL || status > 0) {
            if (collator != NULL) close_fn(collator);
            dlclose(handle);
            continue;
        }
        verbal_state.handle = handle;
        verbal_state.open = open_fn;
        verbal_state.strcoll_utf8 = strcoll_fn;
        verbal_state.close = close_fn;
        verbal_state.collator = collator;
        verbal_state.error = 0;
        return;
    }
    verbal_state.error = (count == 0u) ? 1 : 2;
}

int32_t verbal_collate_compare(const uint8_t *a, size_t a_len, const uint8_t *b, size_t b_len, int32_t *out) {
    if (out == NULL) return 4;
    if ((a == NULL && a_len != 0u) || (b == NULL && b_len != 0u)) return 4;
    if (pthread_once(&verbal_once, verbal_init) != 0) return 5;
    if (verbal_state.error != 0) return verbal_state.error;
    if (a_len > (size_t)INT32_MAX || b_len > (size_t)INT32_MAX) return 6;
    const char *a_ptr = (a_len == 0u) ? "" : (const char *)a;
    const char *b_ptr = (b_len == 0u) ? "" : (const char *)b;
    if (pthread_mutex_lock(&verbal_lock) != 0) return 5;
    int32_t status = 0;
    int32_t result = verbal_state.strcoll_utf8(
        verbal_state.collator,
        a_ptr,
        (int32_t)a_len,
        b_ptr,
        (int32_t)b_len,
        &status
    );
    pthread_mutex_unlock(&verbal_lock);
    if (status > 0) return 3;
    *out = (result < 0) ? -1 : ((result > 0) ? 1 : 0);
    return 0;
}
