// Deliberately unsafe negative controls: sanitizer must reject these.
#include <cstdlib>
#include <cstring>
#include <pthread.h>

void* volatile allocation;
pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
void allocateUnsafe() noexcept [[clang::nonblocking]] {
  allocation = std::malloc(64);
}
void lockUnsafe() noexcept [[clang::nonblocking]] {
  pthread_mutex_lock(&mutex);
  pthread_mutex_unlock(&mutex);
}
int main(int argc, char** argv) {
  if (argc != 2) return 2;
  if (std::strcmp(argv[1], "allocation") == 0) allocateUnsafe();
  else if (std::strcmp(argv[1], "mutex") == 0) lockUnsafe();
  else return 2;
  return 0; // A zero exit means instrumentation was ineffective: qualification fails.
}
