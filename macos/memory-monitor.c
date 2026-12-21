#include <dispatch/dispatch.h>
#include <mach/mach.h>
#include <node_api.h>
#include <stdbool.h>
#include <stdlib.h>
#include <sys/sysctl.h>
#include "power.h"

static void number(napi_env env, napi_value object, const char *key, double value) {
    napi_value field;
    napi_create_double(env, value, &field);
    napi_set_named_property(env, object, key, field);
}

static napi_value power(napi_env env, napi_callback_info info) {
    (void)info;
    const struct ors_power_state power = ors_platform_power();
    napi_value result, field;
    napi_create_object(env, &result);
    napi_create_string_utf8(env, power.source, NAPI_AUTO_LENGTH, &field);
    napi_set_named_property(env, result, "source", field);
    napi_create_string_utf8(env, power.thermal, NAPI_AUTO_LENGTH, &field);
    napi_set_named_property(env, result, "thermal", field);
    if (power.percent >= 0) number(env, result, "percent", power.percent);
    return result;
}

static napi_value sample(napi_env env, napi_callback_info info) {
    (void)info;
    mach_port_t host = mach_host_self();
    vm_size_t page = 0;
    vm_statistics64_data_t vm = {0};
    mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
    bool measured = host_page_size(host, &page) == KERN_SUCCESS &&
        host_statistics64(host, HOST_VM_INFO64, (host_info64_t)&vm, &count) == KERN_SUCCESS;
    mach_port_deallocate(mach_task_self(), host);
    uint64_t total = 0;
    size_t length = sizeof(total);
    if (!measured || sysctlbyname("hw.memsize", &total, &length, NULL, 0) != 0 || total == 0) {
        napi_value result;
        napi_get_undefined(env, &result);
        return result;
    }
    uint64_t app_pages = vm.internal_page_count > vm.purgeable_count ?
        vm.internal_page_count - vm.purgeable_count : 0;
    uint64_t compressed = (uint64_t)vm.compressor_page_count * page;
    uint64_t used = (app_pages + vm.wire_count) * page + compressed;
    uint64_t reclaimable = ((uint64_t)vm.free_count + vm.inactive_count) * page;
    uint64_t unused = used < total ? total - used : 0;
    const char *pressure = "unknown";
    int level = 0;
    length = sizeof(level);
    if (sysctlbyname("kern.memorystatus_vm_pressure_level", &level, &length, NULL, 0) == 0) {
        if (level == 1) pressure = "normal";
        else if (level == 2) pressure = "warning";
        else if (level == 4) pressure = "critical";
    }
    napi_value result, text;
    napi_create_object(env, &result);
    number(env, result, "total", (double)total);
    number(env, result, "used", (double)used);
    number(env, result, "available", (double)(unused < reclaimable ? unused : reclaimable));
    number(env, result, "compressed", (double)compressed);
    struct xsw_usage swap = {0};
    length = sizeof(swap);
    if (sysctlbyname("vm.swapusage", &swap, &length, NULL, 0) == 0)
        number(env, result, "swap", (double)swap.xsu_used);
    napi_create_string_utf8(env, pressure, NAPI_AUTO_LENGTH, &text);
    napi_set_named_property(env, result, "pressure", text);
    return result;
}

struct watcher {
    dispatch_source_t source;
    dispatch_queue_t queue;
    napi_threadsafe_function callback;
    bool cleanup_registered;
};

static void changed(void *context) {
    struct watcher *state = context;
    napi_call_threadsafe_function(state->callback, NULL, napi_tsfn_nonblocking);
}

static void fence(void *unused) { (void)unused; }

static void stop_watch(struct watcher *state) {
    if (!state->source) return;
    dispatch_source_cancel(state->source);
    // Finish any event handler before releasing its JavaScript callback.
    dispatch_sync_f(state->queue, NULL, fence);
    dispatch_release(state->source);
    dispatch_release(state->queue);
    state->source = NULL;
    napi_release_threadsafe_function(state->callback, napi_tsfn_abort);
}

static void cleanup(void *context) {
    struct watcher *state = context;
    state->cleanup_registered = false;
    stop_watch(state);
}

static void finalize(napi_env env, void *context, void *hint) {
    (void)hint;
    struct watcher *state = context;
    if (state->cleanup_registered) napi_remove_env_cleanup_hook(env, cleanup, state);
    stop_watch(state);
    free(state);
}

static napi_value stop(napi_env env, napi_callback_info info) {
    struct watcher *state = NULL;
    napi_get_cb_info(env, info, NULL, NULL, NULL, (void **)&state);
    stop_watch(state);
    return NULL;
}

static napi_value watch(napi_env env, napi_callback_info info) {
    napi_value callback, name, cancel;
    size_t argc = 1;
    napi_valuetype type;
    napi_get_cb_info(env, info, &argc, &callback, NULL, NULL);
    if (argc != 1 || napi_typeof(env, callback, &type) != napi_ok || type != napi_function) {
        napi_throw_type_error(env, NULL, "Expected a pressure listener");
        return NULL;
    }
    struct watcher *state = calloc(1, sizeof(*state));
    if (!state) return NULL;
    napi_create_string_utf8(env, "Ollama memory pressure", NAPI_AUTO_LENGTH, &name);
    if (napi_create_threadsafe_function(env, callback, NULL, name, 1, 1, NULL, NULL,
                                        NULL, NULL, &state->callback) != napi_ok) {
        free(state);
        return NULL;
    }
    napi_unref_threadsafe_function(env, state->callback);
    state->queue = dispatch_queue_create("org.ollama-residency.memory", DISPATCH_QUEUE_SERIAL);
    state->source = dispatch_source_create(DISPATCH_SOURCE_TYPE_MEMORYPRESSURE, 0,
        DISPATCH_MEMORYPRESSURE_NORMAL | DISPATCH_MEMORYPRESSURE_WARN | DISPATCH_MEMORYPRESSURE_CRITICAL,
        state->queue);
    if (!state->source) {
        dispatch_release(state->queue);
        napi_release_threadsafe_function(state->callback, napi_tsfn_abort);
        free(state);
        return NULL;
    }
    dispatch_set_context(state->source, state);
    dispatch_source_set_event_handler_f(state->source, changed);
    dispatch_activate(state->source);
    state->cleanup_registered = napi_add_env_cleanup_hook(env, cleanup, state) == napi_ok;
    if (napi_create_function(env, "stop", NAPI_AUTO_LENGTH, stop, state, &cancel) != napi_ok ||
        napi_add_finalizer(env, cancel, state, finalize, NULL, NULL) != napi_ok) {
        finalize(env, state, NULL);
        return NULL;
    }
    return cancel;
}

NAPI_MODULE_INIT() {
    napi_property_descriptor api[] = {
        { .utf8name = "sample", .method = sample },
        { .utf8name = "watch", .method = watch },
        { .utf8name = "power", .method = power },
    };
    napi_define_properties(env, exports, sizeof(api) / sizeof(api[0]), api);
    return exports;
}
