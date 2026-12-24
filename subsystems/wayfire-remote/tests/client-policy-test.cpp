// client-policy-test <proc-root> <pid> prints "contained" or "host"; client-policy-test --globals prints the list.
#include "../src/capture/client-policy.hpp"
#include <cstdlib>
#include <iostream>

int main(int argc, char **argv)
{
    if (argc == 2)
    {
        for (auto& name : appmage::CONTAINER_GLOBALS)
        {
            std::cout << name << "\n";
        }

        return 0;
    }

    std::cout << (appmage::in_container(std::atoi(argv[2]), argv[1]) ? "contained" : "host") << "\n";
}
