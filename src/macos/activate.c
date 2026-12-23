#include <fcntl.h>
#include <launch.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

// launchd retains ownership of the loopback listener across gateway restarts.
int main(int argc, char **argv) {
    if (argc < 3) return 64;
    int *fds = NULL;
    size_t count = 0;
    int err = launch_activate_socket("Gateway", &fds, &count);
    if (err || count != 1) {
        fprintf(stderr, "Gateway socket activation failed: %s (%zu descriptors)\n",
                err ? strerror(err) : "unexpected socket count", count);
        return 1;
    }
    int fd = fds[0];
    free(fds);
    struct sockaddr_in addr = {0};
    socklen_t len = sizeof(addr);
    if (getsockname(fd, (struct sockaddr *)&addr, &len) < 0 ||
        addr.sin_family != AF_INET || ntohl(addr.sin_addr.s_addr) != INADDR_LOOPBACK)
        return 1;
    // Allow the previous direct listener to reclaim the port after a graceful
    // handover, even when a completed local request is still in TCP TIME_WAIT.
    int reuse = 1;
    if (setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse)) < 0) return 1;
    int flags = fcntl(fd, F_GETFD);
    if (flags < 0 || fcntl(fd, F_SETFD, flags & ~FD_CLOEXEC) < 0) return 1;
    char value[32];
    snprintf(value, sizeof(value), "%d", fd);
    if (setenv("RESIDENCY_LISTEN_FD", value, 1) < 0) return 1;
    execv(argv[1], argv + 1);
    perror("start Node");
    return 1;
}
