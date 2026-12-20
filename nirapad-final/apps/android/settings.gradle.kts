pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "NIRAPAD"
include(":shared", ":field", ":citizen", ":operations")
project(":field").projectDir = file("field")
project(":citizen").projectDir = file("citizen")
project(":operations").projectDir = file("operations")

