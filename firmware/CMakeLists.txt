# ESP-IDF project for the Cue Control DMX dongle. Build with firmware/tools/build.sh.
cmake_minimum_required(VERSION 3.16)

# Only build the components the app needs (and their dependencies).
set(COMPONENTS main)

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(cue_dmx)
