#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <sys/syscall.h>
#include <unistd.h>

/* Android x86_64 seccomp rejects legacy rename(2) with ENOSYS, while glibc
 * still calls it. Route rename through renameat(2) on the target rootfs. */
int rename(const char *oldpath, const char *newpath) {
    long result = syscall(SYS_renameat, AT_FDCWD, oldpath, AT_FDCWD, newpath);
#ifdef SYS_renameat2
    if (result == -1 && errno == ENOSYS)
        result = syscall(SYS_renameat2, AT_FDCWD, oldpath, AT_FDCWD, newpath, 0);
#endif
    return (int)result;
}
