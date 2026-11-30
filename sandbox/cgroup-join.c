#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/magic.h>
#include <linux/openat2.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/vfs.h>
#include <unistd.h>

static const char mount_path[] = "/sys/fs/cgroup";

static void fail(const char *message) {
    perror(message);
    exit(EXIT_FAILURE);
}

static const char *relative_group(const char *group) {
    const size_t root_length = sizeof(mount_path) - 1;
    if (strncmp(group, mount_path, root_length) != 0 || group[root_length] != '/') {
        return NULL;
    }
    const char *relative = group + root_length + 1;
    for (const char *part = relative; ; ) {
        const char *separator = strchr(part, '/');
        const size_t length = separator ? (size_t)(separator - part) : strlen(part);
        if (length == 0 || (length == 1 && part[0] == '.') ||
            (length == 2 && part[0] == '.' && part[1] == '.')) {
            return NULL;
        }
        if (!separator) {
            return relative;
        }
        part = separator + 1;
    }
}

static void require_cgroup(int descriptor) {
    struct statfs filesystem;
    if (fstatfs(descriptor, &filesystem) != 0) {
        fail("inspect cgroup filesystem");
    }
    if (filesystem.f_type != CGROUP2_SUPER_MAGIC) {
        errno = ENODEV;
        fail("expected a cgroup v2 filesystem");
    }
}

int main(int argc, char **argv) {
    if (argc < 3 || argv[2][0] != '/') {
        fputs("usage: pika-cgroup-join CGROUP ABSOLUTE_EXECUTABLE [ARG ...]\n", stderr);
        return EXIT_FAILURE;
    }
    const char *relative = relative_group(argv[1]);
    if (!relative) {
        fputs("expected a canonical child of /sys/fs/cgroup\n", stderr);
        return EXIT_FAILURE;
    }
    const int mount = open(mount_path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (mount < 0) {
        fail("open cgroup mount");
    }
    require_cgroup(mount);
    struct open_how how = {
        .flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC,
        .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_XDEV,
    };
    const int group = (int)syscall(SYS_openat2, mount, relative, &how, sizeof(how));
    if (group < 0) {
        fail("open sandbox cgroup");
    }
    require_cgroup(group);
    how.flags = O_WRONLY | O_NOFOLLOW | O_CLOEXEC;
    const int processes = (int)syscall(SYS_openat2, group, "cgroup.procs", &how, sizeof(how));
    if (processes < 0) {
        fail("open sandbox cgroup.procs");
    }
    require_cgroup(processes);
    struct stat info;
    if (fstat(processes, &info) != 0) {
        fail("inspect sandbox cgroup.procs");
    }
    if (!S_ISREG(info.st_mode)) {
        errno = EINVAL;
        fail("expected a regular cgroup.procs file");
    }
    char pid[32];
    const int length = snprintf(pid, sizeof(pid), "%ld\n", (long)getpid());
    if (length <= 0 || (size_t)length >= sizeof(pid)) {
        errno = EOVERFLOW;
        fail("format sandbox process ID");
    }
    ssize_t written;
    do {
        written = write(processes, pid, (size_t)length);
    } while (written < 0 && errno == EINTR);
    if (written != length) {
        if (written >= 0) {
            errno = EIO;
        }
        fail("join sandbox cgroup");
    }
    if (close(processes) != 0 || close(group) != 0 || close(mount) != 0) {
        fail("close sandbox cgroup descriptors");
    }
    execv(argv[2], &argv[2]);
    fail("exec sandbox launcher");
    return EXIT_FAILURE;
}
