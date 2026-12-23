#ifndef ORS_POWER_H
#define ORS_POWER_H
struct ors_power_state {
    const char *source;
    const char *thermal;
    int percent;
};
struct ors_power_state ors_platform_power(void);
#endif
